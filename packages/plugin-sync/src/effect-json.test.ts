import { expect, test } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Cause, Context, Effect, Exit, Layer, Schema } from 'effect'
import { HttpBody, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api'

import { rawRows } from './destination.js'
import { Requests, Sync } from './effect.js'
import { runIngestion } from './executor.js'
import { timestampWindow } from './incremental.js'
import { selectStreams } from './registry.js'
import { createRequestQueue } from './request-queue.js'
import { createSourceServices, nativeRequests } from './source-context.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'
import type { Fetch } from './types.js'

const url = 'https://fixture.invalid/issues?token=private-query'
const request = HttpClientRequest.get(url)
const schema = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String })),
  next: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(Schema.Never),
})
const options = { replay: 'safe', schema } as const
const destination = rawTable({ database: 'test', name: 'issues' })
const retry = { retries: 1, minTimeout: 1, maxRetryTime: 5000, randomize: false }

function provide(fetch: Fetch) {
  const source = createSourceServices({
    fetch, retry, signal: new AbortController().signal, queue: createRequestQueue(1), onRetry() {},
  })
  return Effect.provideService(Requests, source[nativeRequests])
}

function fixture(fetch: Fetch, replay: 'safe' | 'never' = 'safe', maxChunks = 10) {
  const journal = createMemoryJournal()
  const sink = createMemoryDestination()
  const controller = new AbortController()
  const stream = Sync.defineStream({
    id: 'issues', destination, batchSize: 1, budget: { maxChunks },
    incremental: timestampWindow({ start: new Date(0) }),
    read: ({ selection, emit }) => Sync.forEachPage(
      (cursor) => Sync.json('issues.list', { replay, schema }, HttpClientRequest.get(url, {
        urlParams: { cursor, from: selection.from.toISOString(), to: selection.to.toISOString() },
      })),
      ({ items }) => emit(rawRows(items, (item) => item.id)),
    ),
  })
  const selected = selectStreams([Sync.definePipeline({ id: 'demo', streams: [stream] })], [])
  const run = (now = new Date(1000)) => runIngestion({ selected, backfill: undefined }, {
    fetch, retry, journal, destination: sink, now: () => now, signal: controller.signal,
  })
  return { run, controller, sink, journal }
}

test('validates the label and replay when constructing the operation', () => {
  for (const label of ['', 'issues', url, 'GET /issues', `issues.${'x'.repeat(58)}`]) {
    expect(() => Sync.json(label, options, request)).toThrow(/operation label/)
  }
  expect(() => Sync.json('issues.list', { schema, replay: JSON.parse('null') }, request)).toThrow(/replay/)
})

test('returns the same parsed object, including unexpected variants and own __proto__ keys', async () => {
  const original = JSON.parse('{"items":[{"id":"a","__proto__":{"constructor":2},"data":[{"type":"future"}]}],"new":true}')
  const result = await Effect.runPromise(Sync.json('issues.list', options, Effect.succeed(original)).pipe(
    provide(async () => { throw new Error('unexpected wire call') }),
  ))
  expect(result).toBe(original)
  expect(Object.hasOwn(result.items[0], '__proto__')).toBe(true)
  expect(result.items[0]).toMatchObject({ data: [{ type: 'future' }] })
})

test('a plain JSON guard never constructs nested class instances', async () => {
  class Issue extends Schema.Class<Issue>('Issue')({ id: Schema.String }) {}
  const page = Schema.Struct({ items: Schema.Array(Issue) })
  const error = await Effect.runPromise(Sync.json('issues.list', { replay: 'safe', schema: page }, request).pipe(
    provide(async () => Response.json({ items: [{ id: 'private' }] })), Effect.flip,
  ))
  expect(error).toMatchObject({ _tag: 'JsonShapeError', path: ['items', 0] })
  expect(error.message).not.toContain('private')
})

test('an undecoded HTTP response fails as a request usage defect before the JSON guard', async () => {
  const exit = await Effect.runPromiseExit(Sync.json('issues.list', options, HttpClient.get(url)).pipe(
    provide(async () => Response.json({ items: [] })),
  ))
  if (Exit.isSuccess(exit)) throw new Error('Expected a usage defect')
  expect(Cause.hasDies(exit.cause)).toBe(true)
  expect(Cause.squash(exit.cause)).toMatchObject({ message: 'Decode the response inside requestEffect.' })
})

test('shape failures expose declared paths without provider values or record keys', async () => {
  const record = Schema.Struct({ byId: Schema.Record(Schema.String, Schema.Number) })
  const invalid = (label: string, value: unknown, guard: typeof schema | typeof record) =>
    Effect.runPromise(Sync.json(label, { replay: 'safe', schema: guard }, Effect.succeed(value)).pipe(
      provide(async () => { throw new Error('unexpected wire call') }), Effect.flip,
    ))
  const itemError = await invalid('issues.list', { items: [{ id: { value: 'private' } }] }, schema)
  const keyError = await invalid('issues.lookup', { byId: { 'private-key': 'private-value' } }, record)
  expect(itemError).toMatchObject({ _tag: 'JsonShapeError', label: 'issues.list', path: ['items', 0, 'id'] })
  expect(keyError).toMatchObject({ _tag: 'JsonShapeError', label: 'issues.lookup', path: ['byId'] })
  expect(JSON.stringify([itemError, keyError, itemError.message, keyError.message])).not.toContain('private')
})

test('an uncaught guard failure keeps the declared path in the stream result and journal', async () => {
  let sends = 0
  const { run, journal } = fixture(async () => {
    sends++
    return Response.json({ items: [{ id: { 'private-key': 'private-value' } }] })
  })
  const result = await run()
  const error = 'Unexpected JSON response at $["items"][0]["id"].'
  expect(sends).toBe(1)
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', error, checkpointVersion: 0 })
  expect(journal.events.find((event) => event.eventKind === 'work_finished')?.detail).toMatchObject({ error })
  expect(JSON.stringify([result, journal.events])).not.toContain('private')
})

test.each(['{', '{"items":[{}]}', '{"items":[],"next":42}', '{"items":[],"error":"private-body"}'])(
  'rejects malformed data or a provider-defined error envelope without retry (%s)', async (body) => {
    let sends = 0
    const { run, journal } = fixture(async () => { sends++; return new Response(body) })
    const result = await run()
    expect(result.streams[0]).toMatchObject({ outcome: 'failed', rows: 0, checkpointVersion: 0 })
    expect(sends).toBe(1)
    expect(JSON.stringify([result, journal.events])).not.toContain('private')
  },
)

test.each([503, 429, 307, 'disconnect', 'timeout'] as const)('paid GET never replays on %p', async (status) => {
  const sent: unknown[] = []
  const { run, journal } = fixture(async (_, init) => {
    sent.push([init?.method, init?.redirect])
    if (status === 'disconnect') throw Object.assign(new Error('private-message'), { code: 'ECONNRESET' })
    if (status === 'timeout') throw new DOMException('private-message', 'TimeoutError')
    return Response.json({ items: [{ id: 'private-body' }] }, {
      status, headers: { 'Retry-After': '1', location: url },
    })
  }, 'never')
  const result = await run()
  expect(result.ok).toBe(false)
  expect(sent).toEqual([['GET', 'manual']])
  expect(journal.events.some((e) => e.eventKind === 'retry_scheduled')).toBe(false)
  expect(JSON.stringify([result, journal.events])).not.toContain('private')
})

test('a valid-looking 429 schedules a single retry before emitting', async () => {
  let sends = 0
  const { run, journal, sink } = fixture(async () => ++sends === 1
    ? Response.json({ items: [{ id: 'private-body' }] }, { status: 429, headers: { 'Retry-After': '1' } })
    : Response.json({ items: [{ id: 'ok', extra: { new: true } }] }))
  const result = await run()
  expect(result.ok).toBe(true)
  expect(sends).toBe(2)
  expect(journal.events.filter((e) => e.eventKind === 'retry_scheduled')).toMatchObject([
    { retryAt: new Date(2000), errorClass: 'rate_limited', detail: { label: 'issues.list' } },
  ])
  expect(sink.tables.get('test.issues')?.map((row) => row.raw)).toEqual([{ id: 'ok', extra: { new: true } }])
  expect(JSON.stringify([result, journal.events])).not.toContain('private')
})

test('generated client uses the pipeline service and a fresh scoped attempt on retry', async () => {
  const Origin = Context.Service<string>('test/Origin')
  const group = HttpApiGroup.make('issues').add(HttpApiEndpoint.get('list', '/issues', { success: Schema.Unknown }))
  const events: string[] = []
  const program = Effect.gen(function* () {
    const baseUrl = yield* Origin
    const api = yield* HttpApiClient.fromGroup(group, { baseUrl })
    events.push('open')
    yield* Effect.addFinalizer(() => Effect.sync(() => { events.push('close') }))
    return yield* api.list()
  })
  const pipeline = Sync.definePipeline({
    id: 'demo', layer: Layer.succeed(Origin, 'https://fixture.invalid'),
    streams: ({ defineStream }) => [defineStream({
      id: 'issues', destination,
      read: ({ emit }) => Sync.forEachPage(
        () => Sync.json('issues.list', options, program),
        ({ items }) => emit(rawRows(items, (item) => item.id)),
      ),
    })],
  })
  const result = await runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, {
    journal: createMemoryJournal(), destination: createMemoryDestination(), retry,
    fetch: async (input) => {
      events.push(String(input))
      if (events.length === 2) throw Object.assign(new Error('disconnected'), { code: 'ECONNRESET' })
      return Response.json({ items: [{ id: 'ok' }] })
    },
  })
  expect(result.streams[0]).toMatchObject({ outcome: 'succeeded', rows: 1 })
  const attempt = ['open', 'https://fixture.invalid/issues', 'close']
  expect(events).toEqual([...attempt, ...attempt])
})

test('a read-only POST replays its JSON body once, then stops before pulling another page on publication failure', async () => {
  const sent: unknown[] = []
  const failures: string[] = []
  const stream = Sync.defineStream({
    id: 'query', destination, budget: { maxChunkRows: 1 },
    read: ({ emit }) => Sync.forEachPage(
      (cursor) => Effect.flatMap(HttpBody.json({ cursor, limit: 2 }), (body) =>
        Sync.json('issues.query', options, HttpClientRequest.post(url, { body }))),
      ({ items }) => emit(rawRows(items, (item) => item.id)),
    ).pipe(Effect.tapError((error) => Effect.sync(() => { failures.push(error._tag) }))),
  })
  const selected = selectStreams([Sync.definePipeline({ id: 'demo', streams: [stream] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal: createMemoryJournal(), destination: createMemoryDestination(), retry,
    fetch: async (_, init) => {
      sent.push([init?.method, await new Response(init?.body).json()])
      if (sent.length === 1) return new Response('busy', { status: 503 })
      return Response.json({ items: [{ id: 'a' }, { id: 'b' }], next: 'unread' })
    },
  })
  expect(result.ok).toBe(false)
  expect(failures).toEqual(['PublicationError'])
  expect(sent).toEqual([['POST', { limit: 2 }], ['POST', { limit: 2 }]])
})

test('a generated operation keeps its typed decoder failure without leaking the response into diagnostics', async () => {
  const group = HttpApiGroup.make('issues').add(HttpApiEndpoint.get('list', '/issues', { success: schema }))
  const operation = Effect.flatMap(HttpApiClient.fromGroup(group, { baseUrl: 'https://fixture.invalid' }), (api) => api.list())
  const failures: string[] = []
  const stream = Sync.defineStream({
    id: 'issues', destination,
    read: ({ emit }) => Sync.json('issues.list', options, operation).pipe(
      Effect.tapError((error) => Effect.sync(() => { failures.push(error._tag) })),
      Effect.flatMap(({ items }) => emit(rawRows(items, (item) => item.id))),
    ),
  })
  let sends = 0
  const journal = createMemoryJournal()
  const selected = selectStreams([Sync.definePipeline({ id: 'demo', streams: [stream] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: createMemoryDestination(), retry,
    fetch: async () => { sends++; return Response.json({ items: [{ id: { value: 'private-body' } }] }) },
  })
  expect(result.ok).toBe(false)
  expect(failures).toEqual(['SchemaError'])
  expect(sends).toBe(1)
  expect(JSON.stringify([result, journal.events])).not.toContain('private')
})

test('a paid POST never replays its JSON body on an ambiguous failure', async () => {
  const sent: unknown[] = []
  const charge = Effect.flatMap(HttpBody.json({ units: 1 }), (body) =>
    Sync.json('issues.charge', { replay: 'never', schema }, HttpClientRequest.post(url, { body })))
  const failure = await Effect.runPromise(charge.pipe(
    provide(async (_, init) => {
      sent.push([init?.method, await new Response(init?.body).json()])
      throw Object.assign(new Error('disconnected'), { code: 'ECONNRESET' })
    }),
    Effect.flip,
  ))
  expect(failure._tag).toBe('RequestError')
  expect(sent).toEqual([['POST', { units: 1 }]])
})

test('a typed operation failure survives without allowing a second send', async () => {
  const error = { _tag: 'ProviderError', reason: 'declined' }
  const operation = Effect.flatMap(HttpClient.get(url), () => Effect.fail(error))
  let sends = 0
  const failure = await Effect.runPromise(Sync.json('issues.list', options, operation).pipe(
    provide(async () => { sends++; return Response.json({}) }), Effect.flip,
  ))
  expect(failure).toBe(error)
  expect(sends).toBe(1)
})

test('stops a stream of fresh cursors at its chunk budget even when all pages are empty', async () => {
  let sends = 0
  const { run } = fixture(async () => Response.json({ items: [], next: String(++sends) }), 'safe', 3)
  expect((await run()).streams[0]).toMatchObject({ outcome: 'budget_exhausted', checkpointVersion: 0 })
  expect(sends).toBe(3)
})

test('exhausting the page budget leaves a previous successful window intact', async () => {
  let sends = 0
  const { run, journal } = fixture(async () => {
    if (sends++ === 0) return Response.json({ items: [] })
    return Response.json({ items: [], next: String(sends) })
  }, 'safe', 3)
  expect((await run()).ok).toBe(true)
  const before = await journal.readCheckpoint('issues')
  expect((await run(new Date(2000))).streams[0]).toMatchObject({ outcome: 'budget_exhausted', checkpointVersion: 1 })
  expect(sends).toBe(4)
  expect(await journal.readCheckpoint('issues')).toMatchObject({
    version: before.version, successId: before.successId, envelope: before.envelope,
  })
})

test('a failed page after an insert leaves the next run at the old watermark', async () => {
  const published = Promise.withResolvers<void>()
  const calls: URLSearchParams[] = []
  const { run, journal, sink } = fixture(async (input) => {
    calls.push(new URL(input).searchParams)
    switch (calls.length) {
      case 1: return Response.json({ items: [] })
      case 2: case 4: return Response.json({ items: [{ id: 'first' }], next: 'more' })
      case 3:
        await published.promise
        return Response.json({ items: [{ id: 42 }] })
      default: return Response.json({ items: [{ id: 'last' }] })
    }
  })
  const append = journal.append
  journal.append = async (events) => {
    await append(events)
    if (events.some((event) => event.sinkEvidence === 'clickhouse_ack')) published.resolve()
  }
  expect((await run()).ok).toBe(true)
  const later = new Date(2000)
  expect((await run(later)).streams[0]).toMatchObject({ outcome: 'failed', rows: 1, checkpointVersion: 1 })
  expect((await journal.readCheckpoint('issues')).envelope?.state).toEqual({ watermark: new Date(1000).toISOString() })
  expect((await run(later)).streams[0]).toMatchObject({ outcome: 'succeeded', checkpointVersion: 2 })
  expect(calls.slice(1).every((params) => params.get('from') === new Date(1000).toISOString())).toBe(true)
  expect(calls.slice(1).map((params) => params.get('cursor'))).toEqual([null, 'more', null, 'more'])
  expect(sink.tables.get('test.issues')?.map((row) => row.id)).toEqual(['first', 'last'])
})

test('cancelling a scheduled retry does not send again or complete the window', async () => {
  let sends = 0
  const { run, journal, controller } = fixture(async () => {
    sends++
    return new Response('busy', { status: 429, headers: { 'Retry-After': '3' } })
  })
  const scheduled = Promise.withResolvers<void>()
  const append = journal.append
  journal.append = async (events) => {
    await append(events)
    if (events.some((event) => event.eventKind === 'retry_scheduled')) scheduled.resolve()
  }
  const running = run()
  await scheduled.promise
  controller.abort()
  expect((await running).streams[0]).toMatchObject({ outcome: 'cancelled', checkpointVersion: 0 })
  expect(sends).toBe(1)
})

test('cancelling a JSON operation aborts its in-flight send and closes the attempt scope', async () => {
  const controller = new AbortController()
  const entered = Promise.withResolvers<AbortSignal>()
  const closed = Promise.withResolvers<void>()
  const operation = Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.sync(() => closed.resolve()))
    const response = yield* HttpClient.get(url)
    return yield* response.json
  })
  const pending = Effect.runPromiseExit(Sync.json('issues.list', options, operation).pipe(
    provide(async (_, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('Missing transport signal')
      entered.resolve(signal)
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }),
  ), { signal: controller.signal })
  const signal = await entered.promise
  controller.abort()
  await closed.promise
  expect((await pending)._tag).toBe('Failure')
  expect(signal.aborted).toBe(true)
})
