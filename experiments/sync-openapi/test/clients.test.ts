import { describe, expect, test } from 'bun:test'
import { definePipeline, runIngestion, selectStreams, type Fetch } from '@chkit/plugin-sync'
import { createMemoryDestination, createMemoryJournal } from '@chkit/plugin-sync/testing'
import { Context, Effect, Result } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import * as Generated from '../generated/schema.js'
import * as Types from '../generated/types.js'
import * as hand from '../hand.js'
import { issues } from '../issues.js'
import * as operation from '../operation.js'
import { base, page as validate, ProviderError } from '../provider.js'
import * as schema from '../schema.js'
import * as typed from '../typed.js'
import { Sync } from '@chkit/plugin-sync/effect'
import { fixture } from './fixture.js'

const page = { items: [{ id: '1', extra: { nested: ['new', 2, null], values: [{ attribute_type: 'future', extension: { x: true } }] } }] }
const throttle = (body: unknown) => Response.json(body, { status: 429, headers: { 'Retry-After': '1' } })

for (const [name, client] of Object.entries({ hand, typed, operation, schema })) {
  describe(name, () => {
    function ingest(fetch: Fetch, signal?: AbortSignal) {
      const sink = createMemoryDestination()
      const selected = selectStreams([definePipeline({ id: 'demo', streams: [issues(client.list)] })], [])
      const result = runIngestion({ selected, backfill: undefined }, {
        destination: sink, journal: createMemoryJournal(), fetch, signal, retry: { retries: 0 },
      })
      return { result, sink }
    }

    test('preserves raw JSON, follows opaque cursor through empty page and stops at null', async () => {
      const cursor = 'a /+?&=π'
      const io = fixture(Response.json({ items: [], next: cursor }), Response.json({ ...page, next: null }))
      const { result, sink } = ingest(io.fetch)
      expect((await result).streams[0]).toMatchObject({ outcome: 'succeeded', rows: 1 })
      expect(sink.tables.get('demo.issues')?.map(row => row.raw)).toEqual(page.items)
      expect(sink.tables.get('demo.issues')?.[0]?.id).toBe('1')
      expect(io.requests.map(r => [r.method, r.url])).toEqual([
        ['GET', `${base}/issues`], ['GET', `${base}/issues?${new URLSearchParams({ cursor })}`],
      ])
    })

    test('absent next terminates', async () => {
      const io = fixture(Response.json(page))
      expect((await ingest(io.fetch).result).ok).toBe(true)
      expect(io.requests).toHaveLength(1)
    })

    test('rejects non-adjacent cycles before another request', async () => {
      const io = fixture(...['a', 'b', 'a'].map(next => Response.json({ items: [], next })))
      expect((await ingest(io.fetch).result).streams[0]).toMatchObject({ outcome: 'failed' })
      expect(io.requests).toHaveLength(3)
    })

    test('rejects malformed pages, invalid JSON and successful error envelopes', async () => {
      for (const response of [
        Response.json({ items: [{ id: 3 }] }), Response.json({ ...page, next: false }),
        Response.json({ error: 'sensitive' }), new Response('{'),
      ]) {
        const io = fixture(response)
        const result = await io.run(client.list())
        expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProviderError', reason: 'response' } })
        expect(io.requests).toHaveLength(1)
      }
      const io = fixture(Response.json({ ...page, error: 'sensitive' }))
      expect(await io.run(client.list())).toMatchObject({ _tag: 'Failure', failure: { reason: 'envelope' } })
    })

    test('read-only POST repeats with identical encoded path and JSON after malformed 429', async () => {
      const io = fixture(throttle({ bad: true }), Response.json(page))
      expect(await io.run(client.query('a/b ?#π', 7))).toMatchObject({ _tag: 'Success', success: page })
      expect(io.retries).toEqual([1000])
      expect(io.requests).toHaveLength(2)
      for (const req of io.requests) {
        expect(req.method).toBe('POST')
        expect(req.url).toBe(`${base}/objects/a%2Fb%20%3F%23%CF%80/records/query`)
        expect(req.headers.get('content-type')).toContain('application/json')
        expect(await req.json()).toEqual({ limit: 7 })
      }
    })

    test('dot segments fail before transport', async () => {
      const io = fixture()
      expect(Result.isFailure(await io.run(client.query('..', 1)))).toBe(true)
      expect(io.requests).toHaveLength(0)
    })

    test('paid POST cannot replay despite retryable provider failure', async () => {
      for (const response of [throttle({ message: 'sensitive' }), new Response('', { status: 503 })]) {
        const io = fixture(response, Response.json(page))
        const result = await io.run(client.charge(4))
        expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProviderError' } })
        expect(JSON.stringify(result)).not.toContain('sensitive')
        expect(io.requests).toHaveLength(1)
        expect(io.retries).toEqual([])
        expect(io.requests[0]?.url).toBe(`${base}/charges`)
        expect(await io.requests[0]?.json()).toEqual({ amount: 4 })
      }
    })

    test('host cancellation reaches bound transport and stops the reader', async () => {
      const started = Promise.withResolvers<void>()
      const controller = new AbortController()
      let calls = 0
      let aborted = false
      const { result } = ingest((_, init) => new Promise((_, reject) => {
        calls++
        init?.signal?.addEventListener('abort', () => { aborted = true; reject(init.signal?.reason) })
        started.resolve()
      }), controller.signal)
      await started.promise
      controller.abort()
      expect((await result).streams[0]).toMatchObject({ outcome: 'cancelled' })
      expect(aborted).toBe(true)
      expect(calls).toBe(1)
    })
  })
}

const generated = Effect.flatMap(HttpClient.HttpClient, http =>
  Generated.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(base))).listIssues(undefined))

test('manual generated errors retain response only when decoding succeeds', async () => {
  for (const [body, tag] of [[{ message: 'slow' }, 'ListIssues429'], [{}, 'SchemaError']] as const) {
    const io = fixture(throttle(body))
    const result = await io.run(Sync.requestEffect('issues.list', { replay: 'never', status: 'manual' }, generated))
    expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: tag } })
    expect(Result.isFailure(result) && 'response' in result.failure).toBe(tag === 'ListIssues429')
  }
})

test('default rejects before decode, releases the unread body and passes facts after mapping', async () => {
  const response = throttle({ message: 'slow' })
  const io = fixture(response)
  const observed: unknown[] = []
  const result = await io.run(Sync.requestEffect('issues.list', {
    replay: 'safe',
    classify(error, facts) {
      observed.push([error.reason, { status: facts.status, retryAfterMs: facts.retryAfterMs, classification: facts.classification }])
      return { kind: 'permanent' }
    },
  }, generated.pipe(Effect.mapError(e => new ProviderError({ reason: e._tag === 'HttpClientError' ? 'response' : 'envelope' })))))
  expect(result).toMatchObject({ _tag: 'Failure' })
  expect(observed).toEqual([['response', { status: 429, retryAfterMs: 1000, classification: { kind: 'rate_limited', retryAfterMs: 1000 } }]])
  expect(response.bodyUsed).toBe(true)
  expect(io.retries).toEqual([])
})

test('unwrapped official type-only client trusts malformed JSON shape', async () => {
  const invalid = { items: [{ id: 7 }] }
  const io = fixture(Response.json(invalid))
  const unchecked = Effect.flatMap(HttpClient.HttpClient, http =>
    Types.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(base))).listIssues(undefined))
  expect(await io.run(Sync.requestEffect('issues.list', { replay: 'safe' }, unchecked)))
    .toMatchObject({ _tag: 'Success', success: invalid })
})

test('minimal guard returns the original JSON by reference', () => {
  expect(Effect.runSync(validate(page))).toBe(page)
})

test('even the schema client does not enforce integer request constraints', async () => {
  const io = fixture(Response.json(page))
  expect(Result.isSuccess(await io.run(schema.query('demo', 1.5)))).toBe(true)
  expect(await io.requests[0]?.json()).toEqual({ limit: 1.5 })
})

test('interruption during Retry-After does not dispatch the next request', async () => {
  const io = fixture(throttle({ message: 'slow' }), Response.json(page))
  const controller = new AbortController()
  const running = io.run(operation.list(), controller.signal)
  await io.retrying
  controller.abort()
  await expect(running).rejects.toBeDefined()
  expect(io.requests).toHaveLength(1)
})

test('200 envelope policy may retry and each attempt closes its own scope', async () => {
  const io = fixture(Response.json({ ...page, error: 'busy' }, { headers: { 'retry-after': '1' } }), Response.json(page))
  const trace: string[] = []
  const program = Effect.gen(function* () {
    trace.push('opened')
    yield* Effect.addFinalizer(() => Effect.sync(() => { trace.push('closed') }))
    const response = yield* HttpClient.get(`${base}/issues`)
    return yield* validate(yield* response.json)
  })
  const result = await io.run(Sync.requestEffect('issues.list', {
    replay: 'safe',
    classify(error, facts) {
      return error._tag === 'ProviderError' && error.reason === 'envelope' && facts.status === 200
        ? { kind: 'rate_limited', retryAfterMs: facts.retryAfterMs }
        : facts.classification
    },
  }, program))
  expect(Result.getOrThrow(result)).toEqual(page)
  expect(io.retries).toEqual([1000])
  expect(trace).toEqual(['opened', 'closed', 'opened', 'closed'])
})

test('a generated call retains the customer service and consumes its response in scope', async () => {
  class Tenant extends Context.Service<Tenant, string>()('Tenant') {}
  const response = Response.json(page)
  const io = fixture(response)
  const program = Sync.requestEffect('issues.list', { replay: 'safe' }, Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const api = Types.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(yield* Tenant)))
    return yield* validate(yield* api.listIssues(undefined))
  }))
  const result = await io.run(Effect.provideService(program, Tenant, base))
  expect(Result.getOrThrow(result)).toEqual(page)
  expect(response.bodyUsed).toBe(true)
})
