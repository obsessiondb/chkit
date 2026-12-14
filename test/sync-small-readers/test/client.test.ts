import { expect, expectTypeOf, test } from 'bun:test'
import { definePipeline, rawRows, rawTable } from '@chkit/plugin-sync'
import { type Requests, Sync as Native } from '@chkit/plugin-sync/effect'
import { Context, Effect, Layer, type Schema, type Scope } from 'effect'
import { HttpClient, type HttpClientError } from 'effect/http'
import { listIssues } from '../client.js'
import { IssuePage, issueUrl } from '../issues.js'
import { buyReport, queryRecords } from '../posts.js'
import type { RequestError } from './adapter.js'
import { cutoff, fixture } from './offline.js'
import { Sync } from './proposed.js'

const range = { from: new Date('2026-01-01T00:00:00Z'), to: cutoff }
const destination = rawTable({ database: 'demo', name: 'records' })

function probe<E>(read: Effect.Effect<void, E, Requests | Scope.Scope>) {
  return definePipeline({ id: 'probe', streams: [Native.defineStream({ id: 'operation', destination, read: () => read })] })
}

test('schema inference, remaining services and failures are precise', () => {
  const simple = Sync.getJson(issueUrl(range), IssuePage)
  const typed = listIssues(range)
  expectTypeOf<Effect.Success<typeof typed>>().toEqualTypeOf<typeof IssuePage.Type>()
  expectTypeOf<Effect.Success<typeof simple>>().toEqualTypeOf<typeof IssuePage.Type>()
  expectTypeOf<Effect.Services<typeof typed>>().toEqualTypeOf<Requests>()
  expectTypeOf<Effect.Error<typeof simple>>().toEqualTypeOf<RequestError>()
  expectTypeOf<Effect.Error<typeof typed>>().toEqualTypeOf<Schema.SchemaError | HttpClientError.HttpClientError | RequestError>()
  expectTypeOf<Parameters<typeof queryRecords>[0]>().toEqualTypeOf<'people' | 'companies'>()
  expectTypeOf<Parameters<typeof queryRecords>[1]>().toEqualTypeOf<{ readonly limit: number }>()
})

test('a malformed page gives a catchable schema error or a redacted default request failure', async () => {
  const errors: string[] = []
  const pipeline = probe(Effect.gen(function* () {
    const typed = yield* Effect.flip(listIssues(range))
    errors.push(typed._tag)
    const simple = yield* Effect.flip(Sync.getJson(issueUrl(range), IssuePage))
    errors.push(simple._tag)
    return yield* Effect.fail(simple)
  }))
  const { run, journal } = fixture(pipeline, async () => Response.json({ items: [{ id: { value: 'fixture-marker' } }] }))
  expect((await run()).ok).toBe(false)
  expect(errors).toEqual(['SchemaError', 'RequestError'])
  expect(JSON.stringify(journal.events)).not.toContain('fixture-marker')
})

test('the read-only POST replays the same encoded operation on 503', async () => {
  const observed: unknown[] = []
  const pipeline = definePipeline({ id: 'demo', streams: [Native.defineStream({
    id: 'records', destination,
    read: ({ emit }) => Effect.gen(function* () {
      const { data } = yield* queryRecords('people', { limit: 100 })
      yield* emit(rawRows(data, (row) => row.id))
    }),
  })] })
  const { run, destination: sink, journal } = fixture(pipeline, async (url, init) => {
    observed.push([init?.method, new URL(url).pathname, new Headers(init?.headers).get('content-type'), await new Response(init?.body).json()])
    return observed.length === 1
      ? new Response('unavailable', { status: 503 })
      : Response.json({ data: [{ id: 'person' }] })
  })
  expect((await run()).ok).toBe(true)
  const request = ['POST', '/objects/people/records/query', 'application/json', { limit: 100 }]
  expect(observed).toEqual([request, request])
  expect(sink.tables.get('demo.records')?.[0]?.id).toBe('person')
  expect(journal.events.find((e) => e.eventKind === 'retry_scheduled')?.detail.label).toBe('records.query')
})

test('invalid POST bodies fail before transport', async () => {
  const failures: string[] = []
  const pipeline = probe(Effect.gen(function* () {
    failures.push((yield* Effect.flip(queryRecords('companies', { limit: 0 })))._tag)
    failures.push((yield* Effect.flip(buyReport({ recordId: '' })))._tag)
  }))
  const { run, calls } = fixture(pipeline, async () => Response.json({}))
  expect((await run()).ok).toBe(true)
  expect(failures).toEqual(['HttpBodyError', 'HttpBodyError'])
  expect(calls).toHaveLength(0)
})

test.each([429, 503, 307, 'disconnect'] as const)('never replay a paid POST on %p', async (status) => {
  const sent: unknown[] = []
  const pipeline = probe(Effect.asVoid(buyReport({ recordId: 'one' })))
  const { run, journal } = fixture(pipeline, async (url, init) => {
    sent.push([init?.method, new URL(url).pathname, await new Response(init?.body).json(), init?.redirect])
    if (status === 'disconnect') throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' })
    return Response.json({ receipt: 'misleading' }, { status, headers: { 'Retry-After': '1' } })
  })
  expect((await run()).ok).toBe(false)
  expect(sent).toEqual([['POST', '/reports', { recordId: 'one' }, 'error']])
  expect(journal.events.some((e) => e.eventKind === 'retry_scheduled')).toBe(false)
})

test('manual status keeps Retry-After after mapping and closes each attempt before retry', async () => {
  const order: string[] = []
  const facts: unknown[] = []
  const op = Sync.requestEffect('issues.manual', {
    replay: 'safe', status: 'manual',
    classify(error, observed) {
      expectTypeOf(error).toEqualTypeOf<'refused'>()
      facts.push(observed)
      return observed.classification
    },
  }, Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.sync(() => { order.push('closed') }))
    const response = yield* HttpClient.get(issueUrl(range))
    if (response.status === 429) return yield* Effect.fail('quota')
  }).pipe(Effect.mapError(() => 'refused' as const)))
  const { run } = fixture(probe(op), async () => {
    order.push('fetch')
    return order.length === 1
      ? new Response('not JSON', { status: 429, headers: { 'Retry-After': '1' } })
      : Response.json({})
  })
  expect((await run()).ok).toBe(true)
  expect(order).toEqual(['fetch', 'closed', 'fetch', 'closed'])
  expect(facts).toEqual([{ status: 429, retryAfterMs: 1000, classification: { kind: 'rate_limited', retryAfterMs: 1000 } }])
})

test('provider classification cannot authorize replay for a never operation', async () => {
  const op = Sync.requestEffect('reports.buy', {
    replay: 'never', classify: () => ({ kind: 'transient' }),
  }, HttpClient.post('https://fixture.invalid/reports'))
  const { run, calls } = fixture(probe(Effect.asVoid(op)), async () => new Response('', { status: 400 }))
  expect((await run()).ok).toBe(false)
  expect(calls).toHaveLength(1)
})

test('an explicit pipeline Layer shares operations, each call obtains its own bound HTTP service', async () => {
  const client = Context.Service<{ query: typeof queryRecords }>('demo/Client')
  const lifetime: string[] = []
  const layer = Layer.effect(client, Effect.acquireRelease(
    Effect.sync(() => { lifetime.push('open'); return { query: queryRecords } }),
    () => Effect.sync(() => { lifetime.push('close') }),
  ))
  const pipeline = Sync.definePipeline({
    id: 'shared', layer,
    streams: ({ defineStream }) => (['companies', 'people'] as const).map((object) => defineStream({
      id: object, destination: rawTable({ database: 'demo', name: object }),
      read: ({ emit }) => Effect.gen(function* () {
        const api = yield* client
        const { data } = yield* api.query(object, { limit: 1 })
        yield* emit(rawRows(data, (row) => row.id))
      }),
    })),
  })
  const { run, calls } = fixture(pipeline, async () => {
    lifetime.push('query')
    return Response.json({ data: [{ id: 'example' }] })
  })
  expect((await run()).ok).toBe(true)
  expect(lifetime).toEqual(['open', 'query', 'query', 'close'])
  expect(calls.map((url) => url.pathname).sort()).toEqual(['/objects/companies/records/query', '/objects/people/records/query'])
})

test('classification can decline a replay on a safe operation after reading the status', async () => {
  const seen: number[] = []
  const op = Sync.requestEffect('issues.list', {
    replay: 'safe',
    classify(error, facts) {
      expectTypeOf(error).toEqualTypeOf<HttpClientError.HttpClientError>()
      if (facts.status !== undefined) seen.push(facts.status)
      return { kind: 'permanent' }
    },
  }, HttpClient.get(issueUrl(range)))
  const { run, calls } = fixture(probe(Effect.asVoid(op)), async () => new Response('', { status: 503 }))
  expect((await run()).ok).toBe(false)
  expect(calls).toHaveLength(1)
  expect(seen).toEqual([503])
})

test('status filtering rejects valid-looking error pages without writing cursor or body into the journal', async () => {
  const { run, journal } = fixture(probe(Effect.asVoid(listIssues(range, 'marker-cursor'))), async () =>
    Response.json({ items: [{ id: 'marker-body' }] }, { status: 400 }))
  expect((await run()).ok).toBe(false)
  expect(JSON.stringify(journal.events)).not.toContain('marker-')
})
