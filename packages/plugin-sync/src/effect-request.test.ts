import { expect, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'

import { rawTable } from '@chkit/core'
import { Cause, Clock, Context, Effect, Exit, Fiber, Layer, References, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { HttpApiClient, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api'
import { TestClock } from 'effect/testing'

import { RequestError, Requests, Sync } from './effect.js'
import { HttpError } from './errors.js'
import { runIngestion } from './executor.js'
import { definePipeline, selectStreams } from './registry.js'
import { createRequestQueue } from './request-queue.js'
import { createSourceServices, nativeRequests, type SourceServicesInput } from './source-context.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'

const url = 'https://private.example.test/private-id?key=private-key'
const read = HttpClient.get(url, { headers: { authorization: 'private-header' } }).pipe(Effect.flatMap((r) => r.json))
const retry = { retries: 1, minTimeout: 1, randomize: false, maxRetryTime: 2000 }
const destination = rawTable({ database: 'test', name: 'events' })

function runtime(overrides: Partial<SourceServicesInput> = {}) {
  const source = createSourceServices({
    fetch: async () => Response.json({ id: 'ok' }),
    retry, queue: createRequestQueue(1),
    signal: new AbortController().signal, onRetry() {}, ...overrides,
  })
  return Effect.provideService(Requests, source[nativeRequests])
}

test('non-JSON 429 is filtered before decode, paces a retry and closes the unread body without cloning', async () => {
  const events: string[] = []
  const request = Sync.requestEffect('items.list', {
    replay: 'safe',
    classify: (error, facts) => {
      events.push(error.reason._tag, String(facts.retryAfterMs))
      return facts.classification
    },
  }, read)
  const value = await Effect.runPromise(request.pipe(runtime({
    fetch: async () => {
      events.push('send')
      if (events.length > 1) return Response.json({ id: 'ok' })
      const response = new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('private-body')) },
        cancel() { events.push('cancel') },
      }), { status: 429, headers: { 'Retry-After': '0.02' } })
      response.clone = () => { throw new Error('must not clone') }
      return response
    },
    onRetry: (_, delay) => { events.push(`retry ${delay}`) },
  })))
  expect(value).toEqual({ id: 'ok' })
  expect(events).toEqual(['send', 'StatusCodeError', '20', 'cancel', 'retry 20', 'send'])
})

const api = HttpApiGroup.make('items').add(HttpApiEndpoint.get('list', '/private-id', {
  success: Schema.Struct({ id: Schema.String }),
  error: [
    Schema.Struct({ _tag: Schema.Literal('Quota') }).pipe(HttpApiSchema.status(429)),
    Schema.Struct({ _tag: Schema.Literal('Missing') }).pipe(HttpApiSchema.status(404)),
  ],
}))
const generated = Effect.gen(function* () {
  const client = yield* HttpApiClient.fromGroup(api, { baseUrl: url })
  return yield* client.list()
})

test.each(['modeled', 'malformed', 'schema'])('generated %s 429 retains Retry-After, then returns a modeled 404', async (mode) => {
  const seen: unknown[] = []
  let sends = 0
  const request = Sync.requestEffect('items.list', {
    status: 'manual', replay: 'safe',
    classify(error, facts) {
      seen.push([error._tag, facts.status, facts.retryAfterMs])
      return facts.classification
    },
  }, mode === 'schema' ? generated.pipe(Effect.catchCause((cause) => {
    const schema = cause.reasons.find((reason) => Cause.isFailReason(reason) && Schema.isSchemaError(reason.error))
    return schema && Cause.isFailReason(schema) ? Effect.fail(schema.error) : Effect.failCause(cause)
  })) : generated)
  const error = await Effect.runPromise(Effect.flip(request).pipe(runtime({
    fetch: async () => ++sends === 1
      ? Response.json({ _tag: mode === 'modeled' ? 'Quota' : 'private-body' }, { status: 429, headers: { 'Retry-After': '0.02' } })
      : Response.json({ _tag: 'Missing' }, { status: 404 }),
  })))
  expect(error).toEqual({ _tag: 'Missing' })
  expect(seen).toEqual([[mode === 'modeled' ? 'Quota' : mode === 'malformed' ? 'HttpClientError' : 'SchemaError', 429, 20], ['Missing', 404, undefined]])
  expect(sends).toBe(2)
})

test.each([302, 307, 308])('paid POST rejects %i without following a redirect or retrying', async (status) => {
  const sent: unknown[] = []
  const provide = runtime({ fetch: async (_, init) => {
    sent.push([init?.method, init?.redirect])
    return new Response(null, { status, headers: { location: url } })
  } })
  const request = Sync.requestEffect('billing.charge', { replay: 'never' }, HttpClient.post(url))
  const error = await Effect.runPromise(Effect.flip(request).pipe(provide))
  expect(error).toMatchObject({ _tag: 'RequestError', status, classification: { kind: 'permanent' } })
  expect(JSON.stringify(error)).not.toContain('private')
  expect(sent).toEqual([['POST', 'manual']])
})

test.each([200, 429, 503])('HTTP %i never publishes error data or discloses URLs, headers or bodies in journal and output', async (status) => {
  const journal = createMemoryJournal()
  const logs: string[] = []
  let sends = 0
  const stream = Sync.defineStream({
    id: 'items', destination, read: ({ emit }) => Effect.gen(function* () {
      const row = yield* Sync.requestEffect(url, { replay: 'safe' },
        read.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.Number })))))
      yield* emit([{ id: String(row.id), raw: row }])
    }),
  })
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: createMemoryDestination(), retry, log: (message) => logs.push(message),
    fetch: async () => {
      sends++
      return Response.json({ id: status === 200 ? 'private-body' : 42 }, { status, headers: { 'Retry-After': '0' } })
    },
  })
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', rows: 0, error: `Sync request failed (HTTP ${status}).` })
  expect(sends).toBe(status === 200 ? 1 : 2)
  expect(journal.events.filter((e) => e.eventKind === 'retry_scheduled')).toHaveLength(sends - 1)
  expect(JSON.stringify({ result, events: journal.events, logs })).not.toContain('private')
})

test('Promise requests classify before mapping and preserve explicit raw response handling', async () => {
  const seen: unknown[] = []
  const provide = runtime({
    fetch: async () => Response.json({ secret: 'private-body' }, { status: 503 }),
    onRetry: ({ error }) => { seen.push(error.classification.kind) },
  })
  const call = async () => { throw new Error('private-message', { cause: HttpError.withStatus(new Response(), 503) }) }
  const mapped = Sync.request('items.list', { replay: 'safe', mapError: (cause) => {
    seen.push(cause instanceof Error)
    return 'mapped'
  } }, call)
  expect(await Effect.runPromise(Effect.flip(mapped).pipe(provide))).toBe('mapped')
  expect(seen).toEqual([true, 'transient', true])
  const plain = Sync.request('items.list', { replay: 'never' }, async (_, fetch) => (await fetch(url)).json())
  const error = await Effect.runPromise(Effect.flip(plain).pipe(provide))
  expect(error).toBeInstanceOf(RequestError)
  expect(JSON.stringify(error)).not.toContain('private')
  const raw = Sync.request('items.list', {
    replay: 'never', classify: (error) => ({ error, classification: Sync.classifyFailure(error) }),
  }, async (_, fetch) => (await fetch(url)).json())
  expect(await Effect.runPromise(raw.pipe(provide))).toEqual({ secret: 'private-body' })
})

test('pipeline services, span, annotations and test clock reach the attempt', async () => {
  class Token extends Context.Service<Token, string>()('fixture/Token') {}
  const observed: unknown[] = []
  const pipeline = Sync.definePipeline({
    id: 'test', layer: Layer.succeed(Token, 'fixture'),
    streams: (author) => [author.defineStream({
      id: 'items', destination,
      read: () => Effect.gen(function* () {
        const parent = yield* Effect.currentSpan
        const result = yield* Sync.requestEffect('items.list', { replay: 'safe' }, Effect.gen(function* () {
          observed.push(yield* Token, (yield* Effect.currentSpan) === parent, (yield* References.CurrentLogAnnotations).tag, yield* Clock.currentTimeMillis)
          return yield* read
        }))
        observed.push(result)
      }).pipe(Effect.withSpan('reader'), Effect.annotateLogs('tag', 'annotation'), Effect.provide(TestClock.layer())),
    })],
  })
  const result = await runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, {
    journal: createMemoryJournal(), destination: createMemoryDestination(), fetch: async () => Response.json({ id: 'ok' }),
  })
  expect(result.ok).toBe(true)
  expect(observed).toEqual(['fixture', true, 'annotation', 0, { id: 'ok' }])
})

test.each(['direct', 'middleware', 'nested', 'response', 'stream', 'defect'] as const)('rejects %s misuse without replaying it', async (mode) => {
  let calls = 0
  const provide = runtime({
    queue: createRequestQueue(1, { quota: {} }).forGroup('quota'), oneFetchPerAttempt: true,
    fetch: async () => {
      calls++
      return Response.json({}, { status: mode === 'middleware' ? 503 : 200 })
    },
  })
  const request = Sync.requestEffect('items.list', {
    replay: 'safe', classify: () => ({ kind: 'transient' }),
  }, Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    if (mode === 'middleware') return yield* HttpClient.retryTransient(client, { times: 1 }).get(url)
    const response = yield* client.get(url)
    if (mode === 'response') return response
    if (mode === 'stream') return response.stream
    if (mode === 'nested') return yield* Sync.requestEffect('nested.read', { replay: 'never' }, read)
    if (mode === 'defect') return yield* Effect.die('defect')
    return yield* client.get(url)
  }))
  const exit = await Effect.runPromiseExit(request.pipe(provide))
  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
  expect(calls).toBe(1)
})

test('a failed decode and its scope cleanup hold admission until the finalizer settles', async () => {
  const closing = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const sent: number[] = []
  const provide = runtime({ fetch: async () => {
    sent.push(sent.length + 1)
    return Response.json({})
  } })
  const failure = Sync.requestEffect('items.list', { replay: 'safe' }, Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.promise(() => { closing.resolve(); return closed.promise }))
    return yield* HttpClient.get(url).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.String)))
  }))
  const result = Effect.runPromise(Effect.flip(failure).pipe(provide))
  await closing.promise
  const waiting = Effect.runPromise(Sync.requestEffect('next.list', { replay: 'never' }, read).pipe(provide))
  await setImmediate()
  expect(sent).toEqual([1])
  closed.resolve()
  expect(Schema.isSchemaError(await result)).toBe(true)
  expect(await waiting).toEqual({})
  expect(sent).toEqual([1, 2])
})

test('interrupting after a 503 revokes the transport and waits for finalizers without classifying', async () => {
  const received = Promise.withResolvers<void>()
  const finalizing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let classified = false
  let signal: AbortSignal | null | undefined
  const request = Sync.requestEffect('items.list', {
    replay: 'safe', status: 'manual', classify: () => { classified = true; return { kind: 'transient' } },
  }, Effect.gen(function* () {
    yield* HttpClient.get(url)
    yield* Effect.addFinalizer(() => Effect.promise(() => { finalizing.resolve(); return release.promise }))
    received.resolve()
    yield* Effect.never
  }))
  const fiber = Effect.runFork(request.pipe(runtime({
    fetch: async (_, init) => { signal = init?.signal; return new Response('private', { status: 503 }) },
  })))
  await received.promise
  const interrupted = Effect.runPromise(Fiber.interrupt(fiber))
  await finalizing.promise
  expect(signal?.aborted).toBe(true)
  expect(fiber.pollUnsafe()).toBeUndefined()
  release.resolve()
  await interrupted
  const exit = await Effect.runPromise(Fiber.await(fiber))
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
  expect(classified).toBe(false)
})
