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
  expect(events).toEqual(['send', 'cancel', 'StatusCodeError', '20', 'retry 20', 'send'])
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
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', rows: 0, error: status === 200 ? 'Sync could not decode the HTTP 200 response.' : `Sync request failed (HTTP ${status}).` })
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
  const layer = Layer.succeed(Token, 'fixture')
  const pipeline = Sync.definePipeline({
    id: 'test', layer,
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

test.each([408, 425, 500, 502, 403, 410])('status %i survives a domain error mapping', async (status) => {
  let calls = 0
  const domain = { _tag: 'Domain' } as const
  const request = Sync.requestEffect('items.list', { replay: 'safe' }, read.pipe(Effect.mapError(() => domain)))
  const error = await Effect.runPromise(Effect.flip(request).pipe(runtime({
    fetch: async () => { calls++; return new Response(null, { status }) },
  })))
  expect(error).toBe(domain)
  expect(calls).toBe(status === 403 || status === 410 ? 1 : 2)
})

test.each([undefined, 0, 25])('a protocol quota remaps 403 with retry delay override %s', async (override) => {
  const retries: unknown[] = []
  let calls = 0
  const request = Sync.requestEffect('items.list', {
    replay: 'safe', status: 'manual',
    classify(error, facts) {
      return error === 'quota' && facts.status === 403
        ? { kind: 'rate_limited', retryAfterMs: override }
        : facts.classification
    },
  }, Effect.gen(function* () {
    const response = yield* HttpClient.get(url)
    if (response.status === 403 && (yield* response.text) === 'quota') return yield* Effect.fail('quota')
    return yield* response.json
  }))
  const result = await Effect.runPromise(request.pipe(runtime({
    fetch: async () => ++calls === 1
      ? new Response('quota', { status: 403, headers: { 'Retry-After': '0.01' } })
      : Response.json({ id: 'ok' }),
    onRetry: ({ error }, delay) => { retries.push([error.classification.kind, delay]) },
  })))
  expect(result).toEqual({ id: 'ok' })
  expect(retries).toEqual([['rate_limited', override ?? 10]])
})

test.each(['date', 'absent'])('a terminal 429 with %s Retry-After preserves the policy for other partitions', async (mode) => {
  const scheduler = createRequestQueue(1, { provider: {} })
  const queue = scheduler.forGroup('provider', 'first')
  const date = new Date(Date.now() + 60_000).toUTCString()
  const request = Sync.requestEffect('items.list', { replay: 'never', classify: () => ({ kind: 'rate_limited' }) }, read)
  const error = await Effect.runPromise(Effect.flip(request).pipe(runtime({
    queue, oneFetchPerAttempt: true,
    fetch: async () => new Response(null, { status: 429, headers: mode === 'date' ? { 'Retry-After': date } : {} }),
  })))
  expect(error.classification.kind).toBe('rate_limited')
  expect(error.retryAfterMs).toEqual(mode === 'date' ? expect.any(Number) : undefined)
  const signal = new AbortController().signal
  const deadline = { at: performance.now() + 500, reason: new Error('paused') }
  const first = await queue.run(async () => 'admitted', signal, deadline).catch((error: Error) => error.message)
  expect(first).toBe(mode === 'date' ? 'paused' : 'admitted')
  expect(await scheduler.forGroup('provider', 'second').run(async () => 'admitted', signal, deadline)).toBe('admitted')
})

test.each(['reset', 'ECONNREFUSED', 'ConnectionRefused', 'unknown'])('pre-header %s uses the original cause and invalid URLs do not send', async (mode) => {
  const calls: string[] = []
  const provide = runtime({ fetch: async () => {
    calls.push('send')
    if (mode === 'unknown') throw new Error('private-unrecognized')
    if (mode !== 'reset') throw Object.assign(new TypeError('private-refused'), { code: mode })
    throw new TypeError('private-network-error', { cause: { code: 'UND_ERR_SOCKET' } })
  } })
  const invalid = Sync.requestEffect('items.list', { replay: 'safe' }, HttpClient.get('not a URL'))
  const network = Sync.requestEffect('items.list', { replay: 'safe' }, read)
  expect(await Effect.runPromise(Effect.flip(invalid).pipe(provide))).toMatchObject({ classification: { kind: 'permanent' } })
  expect(calls).toEqual([])
  const error = await Effect.runPromise(Effect.flip(network).pipe(provide))
  expect(error).toMatchObject({ classification: { kind: mode === 'unknown' ? 'unknown' : 'transient' } })
  expect(error.message).not.toContain('private')
  expect(calls).toHaveLength(mode === 'unknown' ? 1 : 2)
})

test('interruption cancels a locked body and holds the permit until physical cancellation settles', async () => {
  const reading = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let sends = 0
  const provide = runtime({ fetch: async () => {
    if (++sends > 1) return Response.json({})
    return new Response(new ReadableStream({
      pull() { reading.resolve() },
      cancel() { cancelled.resolve(); return release.promise },
    }, { highWaterMark: 0 }))
  } })
  const request = Sync.requestEffect('items.list', { replay: 'safe' }, read).pipe(provide)
  const fiber = Effect.runFork(request)
  await reading.promise
  const interrupted = Effect.runPromise(Fiber.interrupt(fiber))
  await cancelled.promise
  const waiting = Effect.runPromise(request)
  await setImmediate()
  expect(sends).toBe(1)
  release.resolve()
  await interrupted
  expect(await waiting).toEqual({})
  expect(sends).toBe(2)
})

test('physical send timeout runs the finalizer and waits for delayed IO before the next attempt', async () => {
  const timedOut = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const finalized = Promise.withResolvers<void>()
  let sends = 0
  const provide = runtime({
    requestTimeoutMs: 30,
    fetch: async (_, init) => {
      if (++sends === 1) {
        init?.signal?.addEventListener('abort', () => timedOut.resolve())
        await release.promise
      }
      return Response.json({ id: 'ok' })
    },
  })
  const result = Effect.runPromise(Sync.requestEffect('items.list', { replay: 'safe' }, Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.sync(() => finalized.resolve()))
    return yield* read
  })).pipe(provide))
  await timedOut.promise
  await finalized.promise
  expect(sends).toBe(1)
  release.resolve()
  expect(await result).toEqual({ id: 'ok' })
  expect(sends).toBe(2)
})

test.each(['effect', 'mapped', 'default'])('%s retries record only explicit operation labels', async (kind) => {
  const labels: Array<string | undefined> = []
  const provide = runtime({
    fetch: async () => new Response(null, { status: 503 }),
    onRetry: (_, __, options) => { labels.push(options?.label) },
  })
  for (const label of ['issues.list', 'GET /private-id', 'GET /private?key=private', url, `too.${'x'.repeat(61)}`]) {
    const request = kind === 'effect'
      ? Sync.requestEffect(label, { replay: 'safe' }, read)
      : kind === 'mapped'
        ? Sync.request(label, { replay: 'safe', mapError: () => 'busy' }, async (_, fetch) => fetch(url))
        : Sync.request(label, { replay: 'safe' }, async (_, fetch) => fetch(url))
    await Effect.runPromise(request.pipe(Effect.ignore, provide))
  }
  expect(labels).toEqual(['issues.list', 'request', 'request', 'request', 'request'])
})

test.each(['reset', 'timeout', 'disconnect', 'unknown', '503', '429', '307'] as const)('mapped %s in a paid GET never replays, even with custom classification', async (mode) => {
  for (const replay of ['never', 'safe'] as const) {
    let calls = 0
    const journal = createMemoryJournal()
    const stream = Sync.defineStream({
      id: 'billing', destination,
      read: () => Sync.requestEffect('billing.read', {
        replay,
        classify: (error, facts) => {
          expect(error).toBe('mapped')
          return replay === 'never' ? { kind: 'transient' } : facts.classification
        },
      }, read.pipe(Effect.mapError(() => 'mapped'), Effect.asVoid)),
    })
    const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
    const result = await runIngestion({ selected, backfill: undefined }, {
      journal, destination: createMemoryDestination(), retry,
      fetch: async (_, init) => {
        calls++
        expect(init?.method).toBe('GET')
        expect(init?.redirect).toBe('manual')
        if (mode === 'timeout') throw new DOMException('private-message', 'TimeoutError')
        if (mode === 'unknown') throw new Error('private-unrecognized')
        if (mode === 'disconnect') throw new TypeError('private-network', { cause: { code: 'ECONNRESET' } })
        if (mode === 'reset') throw Object.assign(new Error(url), { code: 'ECONNRESET' })
        return new Response('private-body', { status: Number(mode), headers: { location: url, 'Retry-After': '0' } })
      },
    })
    const expected = replay === 'never' || mode === '307' || mode === 'unknown' ? 1 : 2
    expect(calls).toBe(expected)
    expect(result.streams[0]?.outcome).toBe('failed')
    expect(journal.events.filter((e) => e.eventKind === 'retry_scheduled')).toHaveLength(expected - 1)
    expect(JSON.stringify({ result, events: journal.events })).not.toContain('private')
  }
})

test('cancellation during provider backoff interrupts the reader before retry', async () => {
  const journal = createMemoryJournal()
  const cancel = new AbortController()
  let sent = 0
  const stream = Sync.defineStream({
    id: 'waiting', destination, read: () => Sync.requestEffect('items.list', { replay: 'safe' }, Effect.asVoid(read)),
  })
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal: { ...journal, async append(events) {
      await journal.append(events)
      if (events.some((e) => e.eventKind === 'retry_scheduled')) cancel.abort()
    } },
    destination: createMemoryDestination(), signal: cancel.signal,
    fetch: async () => { sent++; return new Response(null, { status: 429, headers: { 'Retry-After': '10' } }) },
  })
  expect(result.streams[0]).toMatchObject({ outcome: 'cancelled', rows: 0 })
  expect(sent).toBe(1)
})

test.each(['reset', 'partial', 'timeout', 'invalid-json', 'rate-limited', 'override'] as const)('after headers, %s is classified before generated-client error mapping', async (mode) => {
  for (const replay of ['safe', 'never'] as const) {
    for (const mapped of [true, false]) {
      const lifecycle: string[] = []
      const facts: unknown[] = []
      const page = Effect.gen(function* () {
        lifecycle.push('open')
        yield* Effect.addFinalizer(() => Effect.sync(() => { lifecycle.push('close') }))
        return yield* generated
      })
      const request = Sync.requestEffect('items.list', {
        replay, status: 'manual',
        classify(_, observed) {
          facts.push([observed.status, observed.classification.kind, observed.retryAfterMs])
          return mode === 'override' ? { kind: 'permanent' } : observed.classification
        },
      }, page.pipe(Effect.mapError((error) => mapped ? 'mapped' : error)))
      let sends = 0
      const exit = await Effect.runPromiseExit(request.pipe(runtime({
        requestTimeoutMs: mode === 'timeout' ? 25 : 30_000,
        fetch: async () => {
          if (++sends > 1) return Response.json({ id: 'ok' })
          if (mode === 'invalid-json') return new Response('{', { headers: { 'content-type': 'application/json' } })
          let partial = mode === 'partial'
          const body = new ReadableStream({
            pull(controller) {
              if (partial) {
                partial = false
                controller.enqueue(new TextEncoder().encode('{'))
              } else if (mode !== 'timeout') {
                controller.error(Object.assign(new Error('private disconnect'), { code: 'ECONNRESET' }))
              }
            },
          }, { highWaterMark: 0 })
          const headers = new Headers({ 'content-type': 'application/json' })
          if (mode === 'rate-limited') headers.set('retry-after', '0.01')
          return new Response(body, { status: mode === 'rate-limited' ? 429 : 200, headers })
        },
      })))
      const retried = replay === 'safe' && mode !== 'invalid-json' && mode !== 'override'
      expect(sends).toBe(retried ? 2 : 1)
      expect(lifecycle).toEqual(retried ? ['open', 'close', 'open', 'close'] : ['open', 'close'])
      expect(facts).toEqual([mode === 'rate-limited' ? [429, 'rate_limited', 10] : [200, mode === 'invalid-json' ? 'permanent' : 'transient', undefined]])
      expect(Exit.isSuccess(exit)).toBe(retried)
      if (mapped && Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBe('mapped')
    }
  }
})

test('a hung attempt finalizer cannot dispose a shared service early or reuse its client', async () => {
  class Connection extends Context.Service<Connection, string>()('test/Connection') {}
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const disposed = Promise.withResolvers<void>()
  const cancel = new AbortController()
  const events: string[] = []
  const layer = Layer.effect(Connection, Effect.acquireRelease(Effect.succeed('open'), () => Effect.sync(() => {
    events.push('disposed')
    disposed.resolve()
  })))
  const pipeline = Sync.definePipeline({
    id: 'test', layer, streams: ({ defineStream }) => [defineStream({
      id: 'blocked', destination,
      read: () => Sync.requestEffect('items.read', { replay: 'safe' }, Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient
        const connection = yield* Connection
        yield* Effect.addFinalizer(() => Effect.gen(function* () {
          const exit = yield* Effect.exit(client.get(url))
          if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) events.push('revoked')
          yield* Effect.promise(() => release.promise)
          events.push(connection)
        }))
        started.resolve()
        yield* Effect.never
      })),
    })],
  })
  const logs: string[] = []
  const running = runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, {
    journal: createMemoryJournal(), destination: createMemoryDestination(), signal: cancel.signal,
    fetch: async () => { events.push('sent'); return new Response() }, log: (message) => logs.push(message),
  })
  await started.promise
  cancel.abort()
  try {
    expect((await running).streams[0]?.outcome).toBe('cancelled')
    expect(events).toEqual(['revoked'])
    expect(logs).toContain('Native Sync reader cleanup timed out.')
    expect(logs.join(' ')).not.toContain('private')
  } finally {
    release.resolve()
  }
  await disposed.promise
  expect(events).toEqual(['revoked', 'open', 'disposed'])
}, 15_000)

test.each(['defect', 'publish', 'finalizer', 'mixed'])('%s inside requestEffect reports the programmer error without retry', async (mode) => {
  let sends = 0
  const journal = createMemoryJournal()
  const stream = Sync.defineStream({
    id: 'items', destination, read: ({ emit }) => Sync.requestEffect('items.list', { replay: 'safe' },
      read.pipe(Effect.flatMap(() => {
        if (mode === 'publish') return emit([])
        const defect = new TypeError('Missing record field', { cause: new Error('private-cause') })
        if (mode === 'mixed') return Effect.failCause(Cause.combine(Cause.fail(new Error('private-domain')), Cause.die(defect)))
        if (mode === 'finalizer') return Effect.fail(new Error('private-domain')).pipe(Effect.ensuring(Effect.die(defect)))
        throw defect
      })),
    ),
  })
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: createMemoryDestination(), retry,
    fetch: async () => { sends++; return Response.json({}) },
  })
  expect(result.streams[0]?.error).toBe(mode === 'publish' ? 'Publish rows and checkpoints outside requestEffect.' : 'Missing record field')
  expect(sends).toBe(1)
  expect(journal.events.some((event) => event.eventKind === 'retry_scheduled')).toBe(false)
  expect(JSON.stringify({ result, events: journal.events })).not.toContain('private')
})

test.each([404, 429, 503])('mapped HTTP %i preserves safe retry and terminal diagnostics', async (status) => {
  for (const mode of ['promise', 'manual']) {
    const domain = new Error('private-domain')
    const seen: unknown[] = []
    const journal = createMemoryJournal()
    const request = mode === 'promise'
      ? Sync.request('items.list', { replay: 'safe', mapError: () => domain }, async (_, fetch) => fetch(url))
      : Sync.requestEffect('items.list', { replay: 'safe', status: 'manual' },
        HttpClient.get(url).pipe(Effect.flatMap((response) => response.text), Effect.flatMap(() => Effect.fail(domain))))
    const stream = Sync.defineStream({
      id: 'items', destination, read: () => request.pipe(
        Effect.tapError((error) => Effect.sync(() => { seen.push(error) })), Effect.asVoid,
      ),
    })
    const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
    let sends = 0
    const result = await runIngestion({ selected, backfill: undefined }, {
      journal, destination: createMemoryDestination(), retry,
      fetch: async () => {
        sends++
        return new Response('private-body', { status, headers: { 'Retry-After': '0', authorization: 'private-header' } })
      },
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(domain)
    expect(sends).toBe(status === 404 ? 1 : 2)
    const error = `Sync request failed (HTTP ${status}).`
    const detail = { error, status, retryAfterMs: 0 }
    const errorClass = status === 429 ? 'rate_limited' : status === 503 ? 'transient' : 'permanent'
    const retries = journal.events.filter((event) => event.eventKind === 'retry_scheduled')
    expect(retries).toHaveLength(sends - 1)
    if (status !== 404) expect(retries[0]).toMatchObject({ errorClass, detail })
    if (status === 429) expect(retries[0]?.retryAt).toBeInstanceOf(Date)
    expect(journal.events.find((event) => event.eventKind === 'work_finished')).toMatchObject({ errorClass, detail })
    expect(result.streams[0]?.error).toBe(error)
    expect(JSON.stringify({ result, events: journal.events })).not.toContain('private')
  }
})

test.each([404, 200])('HTTP %i converted to a defect stays redacted in results, logs and journal', async (status) => {
  const journal = createMemoryJournal()
  const logs: string[] = []
  const stream = Sync.defineStream({
    id: 'items', destination,
    read: () => Sync.requestEffect('items.list', { replay: 'safe' }, read.pipe(Effect.orDie, Effect.asVoid)),
  })
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  let sends = 0
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: createMemoryDestination(), retry, log: message => logs.push(message),
    fetch: async () => {
      sends++
      return new Response('private-invalid-json', { status, statusText: 'private-status', headers: { authorization: 'private-header' } })
    },
  })
  expect(sends).toBe(1)
  expect(JSON.stringify({ result, events: journal.events, logs })).not.toContain('private')
  const error = status === 200 ? 'Sync could not decode the HTTP 200 response.' : 'Sync request failed (HTTP 404).'
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', rows: 0, error })
  expect(journal.events.find(event => event.eventKind === 'work_finished')).toMatchObject({ detail: { error, status } })
})

test.each([0, 50])('a remapped 403 journals the effective quota delay of %i ms', async (retryAfterMs) => {
  const journal = createMemoryJournal()
  const stream = Sync.defineStream({
    id: 'items', destination,
    read: () => Sync.requestEffect('items.list', {
      replay: 'safe', classify: () => ({ kind: 'rate_limited', retryAfterMs }),
    }, read).pipe(Effect.asVoid),
  })
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  const now = new Date('2026-01-01T00:00:00Z')
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: createMemoryDestination(), retry: { ...retry, minTimeout: 100 }, now: () => now,
    fetch: async () => new Response('private-body', { status: 403, headers: { 'Retry-After': '0.01' } }),
  })
  const detail = { error: 'Sync request failed (HTTP 403).', status: 403, retryAfterMs }
  expect(journal.events.find(event => event.eventKind === 'retry_scheduled')).toMatchObject({
    errorClass: 'rate_limited', detail, retryAt: new Date(now.getTime() + retryAfterMs),
  })
  expect(journal.events.find(event => event.eventKind === 'work_finished')).toMatchObject({ errorClass: 'rate_limited', detail })
  expect(result.streams[0]?.error).toBe(detail.error)
})

test('schema defects keep provider record keys out of Sync diagnostics', async () => {
  const journal = createMemoryJournal()
  const logs: string[] = []
  const schema = Schema.Struct({ byEmail: Schema.Record(Schema.String, Schema.Number) })
  const stream = Sync.defineStream({
    id: 'items', destination,
    read: () => Sync.requestEffect('items.list', { replay: 'safe' }, HttpClient.get(url).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)), Effect.orDie, Effect.asVoid,
    )),
  })
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  let sends = 0
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: createMemoryDestination(), retry, log: message => logs.push(message),
    fetch: async () => {
      sends++
      return Response.json({ byEmail: { 'private@example.test': 'private-invalid' } })
    },
  })
  expect(sends).toBe(1)
  expect(JSON.stringify({ result, events: journal.events, logs })).not.toContain('private')
  const error = 'The native Sync reader failed schema validation.'
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', rows: 0, error })
  expect(journal.events.find(event => event.eventKind === 'work_finished')?.detail).toMatchObject({ error })
})

test.each(['typed', 'die', 'guard', 'guard-die', 'http'] as const)('reader %s failure protects raw provider data without losing safe paths', async (mode) => {
  const journal = createMemoryJournal()
  const logs: string[] = []
  const schema = Schema.Struct({ byEmail: Schema.Record(Schema.String, Schema.Number) })
  const stream = Sync.defineStream({
    id: 'items', destination,
    read: () => Effect.gen(function* () {
      if (mode === 'http') {
        const client = HttpClient.filterStatusOk(HttpClient.make(request =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response('private-body', { status: 404 })))))
        yield* client.get(url)
      } else if (mode === 'guard' || mode === 'guard-die') {
        const guarded = Sync.json('items.list', { replay: 'safe', schema }, read)
        yield* (mode === 'guard' ? guarded : guarded.pipe(Effect.orDie))
      } else {
        const data = yield* Sync.requestEffect('items.list', { replay: 'safe' }, read)
        const decoded = Schema.decodeUnknownEffect(schema)(data)
        yield* (mode === 'typed' ? decoded : decoded.pipe(Effect.orDie))
      }
    }),
  })
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: createMemoryDestination(), retry, log: message => logs.push(message),
    fetch: async () => Response.json({ byEmail: { 'private@example.test': 'private-invalid' } }),
  })
  expect(JSON.stringify({ result, events: journal.events, logs })).not.toContain('private')
  const error = mode === 'http' ? 'Sync request failed (HTTP 404).'
    : mode.startsWith('guard') ? 'Unexpected JSON response at $["byEmail"].' : 'The native Sync reader failed schema validation.'
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', rows: 0, error })
  expect(journal.events.find(event => event.eventKind === 'work_finished')?.detail).toMatchObject({ error })
})
