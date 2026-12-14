import { expect, test } from 'bun:test'
import { rawRows, rawTable, runIngestion, selectStreams } from '@chkit/plugin-sync'
import { JsonShapeError, PublicationError, Sync } from '@chkit/plugin-sync/effect'
import { createMemoryDestination } from '@chkit/plugin-sync/testing'
import { Context, Effect, Layer, Result, Schema } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import * as Api from '../generated/types.js'
import { direct, generated, issues, list, listDirect, query, queryDirect, schema } from '../json.js'
import { base } from '../provider.js'
import { fixture } from './fixture.js'

const secret = 'SENTINEL_916'
const body = '{"items":[{"id":"one","extra":{"nested":[{"type":"future","more":[null,true,3]}]},"__proto__":{"own":true},"constructor":"new"}],"next":null,"outer":"new"}'
const page = JSON.parse(body)
const partial = new TextEncoder().encode('{"items":[')
const busy = () => new Response(secret, { status: 429, headers: { 'retry-after': '1' } })
const reset = () => Object.assign(new Error(secret), { code: 'ECONNRESET' })

for (const [name, input, fetchPage] of [['direct', direct, listDirect], ['generated', generated, list]] as const) {
  const paid = () => Sync.json('paid.lookup', { replay: 'never', schema }, input(secret))

  test(`${name} publishes raw nested fields, follows opaque cursors and preserves method and URL`, async () => {
    const cursor = '?π /+&='
    const io = fixture(Response.json({ items: [], next: '' }), Response.json({ items: [], next: cursor }), new Response(body))
    const { result, sink } = await run(io, issues(fetchPage))
    expect(result.streams[0]).toMatchObject({ outcome: 'succeeded', rows: 1, chunks: 3 })
    expect(io.requests.map(r => [r.method, r.url])).toEqual([
      ['GET', `${base}/issues`], ['GET', `${base}/issues?cursor=`],
      ['GET', `${base}/issues?${new URLSearchParams({ cursor })}`],
    ])
    const stored = sink.tables.get('demo.issues')?.[0]?.raw
    expect(stored).toEqual(page.items[0])
    expect(Object.hasOwn(Object(stored), '__proto__')).toBe(true)
  })

  test(`${name} read-only POST retries identical JSON and encoded path`, async () => {
    const io = fixture(new Response(secret, { status: 503 }), new Response(body))
    const op = name === 'generated' ? query('a/b π', 7) : queryDirect(7)
    expect(Result.getOrThrow(await io.run(op))).toEqual(page)
    expect(io.retries).toEqual([undefined])
    expect(io.requests).toHaveLength(2)
    for (const request of io.requests) {
      expect(request.method).toBe('POST')
      expect(request.url).toBe(`${base}/objects/a%2Fb%20%CF%80/records/query`)
      expect(request.headers.get('content-type')).toContain('application/json')
      expect(await request.json()).toEqual({ limit: 7 })
    }
  })

  test(`${name} guard reports declared fields and positions only`, async () => {
    const invalid = { items: [{ id: { [secret]: secret } }] }
    const io = fixture(Response.json(invalid))
    const failure = Result.getOrThrow(await io.run(Effect.flip(fetchPage(secret))))
    expect(failure).toBeInstanceOf(JsonShapeError)
    expect(failure).toMatchObject({ path: ['items', 0, 'id'] })
    expect(String(failure)).toContain('$["items"][0]["id"]')
    const dynamic = fixture(Response.json({ byId: { [secret]: secret } }))
    const record = Schema.Struct({ byId: Schema.Record(Schema.String, Schema.Number) })
    const op = Sync.json('records.read', { replay: 'safe', schema: record }, input(secret))
    const error = Result.getOrThrow(await dynamic.run(Effect.flip(op)))
    expect(error).toMatchObject({ _tag: 'JsonShapeError', path: ['byId'] })
    expect(JSON.stringify([error, String(error), failure, String(failure)])).not.toContain(secret)
    for (const data of [invalid, { ...page, error: secret }]) {
      const bad = fixture(Response.json(data))
      const { result, sink, logs } = await run(bad, issues(() => fetchPage(secret)))
      expect(result.streams[0]).toMatchObject({ outcome: 'failed', rows: 0 })
      expect(sink.tables.size).toBe(0)
      expect(bad.retries).toEqual([])
      expect(JSON.stringify([result, logs, bad.journal.events, bad.journal.rows])).not.toContain(secret)
    }
  })

  test(`${name} invalid operation labels throw before transport`, () => {
    expect(() => Sync.json(`${base}/?token=${secret}`, { replay: 'safe', schema }, input())).toThrow(/operation label/)
  })

  for (const replay of ['safe', 'never'] as const) {
    const get = replay === 'never' ? paid : () => fetchPage(secret)
    test(`${name} ${replay} distinguishes interrupted HTTP 200 from complete invalid JSON`, async () => {
      for (const afterChunk of [false, true]) {
        let sent = false
        const broken = new Response(new ReadableStream({
          pull(controller) {
            if (afterChunk && !sent) {
              sent = true
              controller.enqueue(partial)
            } else controller.error(reset())
          },
        }, { highWaterMark: 0 }))
        const io = fixture(broken, new Response(body))
        const result = await io.run(get())
        if (replay === 'safe') {
          expect(Result.getOrThrow(result)).toEqual(page)
          expect(io.retries).toEqual([undefined])
          expect(io.journal.events.find(e => e.eventKind === 'retry_scheduled')).toMatchObject({
            errorClass: 'transient', detail: { label: 'issues.list' },
          })
        } else {
          expect(result).toMatchObject({ failure: { _tag: 'RequestError', status: 200, classification: { kind: 'transient' } } })
          expect(io.retries).toEqual([])
        }
        expect(io.requests).toHaveLength(replay === 'safe' ? 2 : 1)
        expect(JSON.stringify(io.journal.events)).not.toContain(secret)
      }
      const invalid = fixture(new Response(partial), new Response(body))
      expect(await invalid.run(get())).toMatchObject({ failure: { _tag: 'RequestError', classification: { kind: 'permanent' } } })
      expect(invalid.requests).toHaveLength(1)
    })

    test(`${name} ${replay} retains malformed 429 retry policy and cancels the unread body`, async () => {
      let cancelled = 0
      const response = new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(secret)) },
        cancel() { cancelled++ },
      }), { status: 429, headers: { 'retry-after': '1' } })
      const io = fixture(response, new Response(body))
      const result = await io.run(get())
      expect(cancelled).toBe(1)
      expect(io.requests).toHaveLength(replay === 'safe' ? 2 : 1)
      expect(io.retries).toEqual(replay === 'safe' ? [1000] : [])
      if (replay === 'safe') expect(Result.getOrThrow(result)).toEqual(page)
      else expect(result).toMatchObject({ failure: {
        _tag: 'RequestError', status: 429, retryAfterMs: 1000, classification: { kind: 'rate_limited' },
      } })
      expect(JSON.stringify([result, io.journal.events])).not.toContain(secret)
    })

    test(`${name} ${replay} interruption releases a locked body without replay`, async () => {
      const waiting = Promise.withResolvers<void>()
      let released = 0
      const response = new Response(new ReadableStream({
        start(c) { c.enqueue(partial) },
        pull() { waiting.resolve() },
        cancel() { released++ },
      }, { highWaterMark: 0 }))
      const io = fixture(response, new Response(body))
      const host = new AbortController()
      const pending = io.run(get(), host.signal)
      await waiting.promise
      host.abort()
      await expect(pending).rejects.toThrow('cancelled')
      expect(released).toBe(1)
      expect(io.requests).toHaveLength(1)
      expect(io.retries).toEqual([])
    })
  }

  test(`${name} paid GET cannot replay or follow redirects`, async () => {
    for (const first of [reset(), new Response(secret, { status: 503 }), new Response(null, { status: 307, headers: { location: base } })]) {
      const io = fixture(first, new Response(body))
      const { result, logs } = await run(io, issues(paid))
      expect(result.streams[0]).toMatchObject({ outcome: 'failed', rows: 0 })
      expect(io.requests.map(r => [r.method, r.redirect])).toEqual([['GET', 'manual']])
      expect(io.retries).toEqual([])
      expect(JSON.stringify([result, logs, io.journal.events])).not.toContain(secret)
    }
  })

  test(`${name} cancellation during cooldown stops before the next send`, async () => {
    const io = fixture(busy(), new Response(body))
    const host = new AbortController()
    const pending = io.run(fetchPage(), host.signal)
    await io.retrying
    host.abort()
    await expect(pending).rejects.toThrow('cancelled')
    expect(io.requests).toHaveLength(1)
  })

  test(`${name} typed publication failure stops after a rate-limited retry`, async () => {
    const io = fixture(busy(), Response.json({ items: [{ id: 'a' }, { id: 'b' }], next: secret }))
    const errors: unknown[] = []
    const stream = Sync.defineStream({
      id: 'issues', destination: rawTable({ database: 'demo', name: 'issues' }), budget: { maxChunkRows: 1 },
      read: ({ emit }) => Sync.forEachPage(fetchPage, ({ items }) =>
        emit(rawRows(items, item => item.id))).pipe(Effect.tapError(e => Effect.sync(() => { errors.push(e) }))),
    })
    const { result, logs, sink } = await run(io, stream)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(PublicationError)
    expect(errors[0]).toMatchObject({ operation: 'emit', reason: 'too_many_rows' })
    expect(result.streams[0]).toMatchObject({ outcome: 'failed', rows: 0, checkpointVersion: 0 })
    expect(sink.tables.size).toBe(0)
    expect(io.requests).toHaveLength(2)
    expect(io.journal.events.filter(e => e.eventKind === 'retry_scheduled')).toMatchObject([
      { errorClass: 'rate_limited', detail: { label: 'issues.list' } },
    ])
    expect(JSON.stringify([result, logs, io.journal.events])).not.toContain(secret)
  })
}

test('generated type-only JSON is returned by reference', async () => {
  let original: unknown
  const input = generated().pipe(Effect.tap(value => Effect.sync(() => { original = value })))
  const io = fixture(new Response(body))
  const result = Result.getOrThrow(await io.run(Sync.json('issues.list', { replay: 'safe', schema }, input)))
  expect(original).toBe(result)
  expect(result).toEqual(page)
})

test('inline Layer reaches the generated operation on both attempts', async () => {
  class Origin extends Context.Service<Origin, string>()('demo/Origin') {}
  const trace: string[] = []
  const pipeline = Sync.definePipeline({
    id: 'demo', layer: Layer.succeed(Origin, base),
    streams: author => [author.defineStream({
      id: 'issues', destination: rawTable({ database: 'demo', name: 'issues' }),
      read: ({ emit }) => Sync.forEachPage(cursor => Sync.json('issues.list', { replay: 'safe', schema }, Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient
        const api = Api.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(yield* Origin)))
        trace.push('open')
        yield* Effect.addFinalizer(() => Effect.sync(() => { trace.push('close') }))
        return yield* api.listIssues({ params: { cursor } })
      })), ({ items }) => emit(rawRows(items, item => item.id))),
    })],
  })
  const io = fixture(reset(), new Response(body))
  const result = await runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, {
    destination: createMemoryDestination(), journal: io.journal, fetch: io.fetch, retry: { retries: 1, minTimeout: 1 },
  })
  expect(result.ok).toBe(true)
  expect(trace).toEqual(['open', 'close', 'open', 'close'])
})

async function run(io: ReturnType<typeof fixture>, stream: ReturnType<typeof issues>) {
  const sink = createMemoryDestination()
  const logs: string[] = []
  const selected = selectStreams([Sync.definePipeline({ id: 'demo', streams: [stream] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal: io.journal, destination: sink, fetch: io.fetch, retry: { retries: 1, minTimeout: 1 },
    log: message => logs.push(message),
  })
  return { result, logs, sink }
}
