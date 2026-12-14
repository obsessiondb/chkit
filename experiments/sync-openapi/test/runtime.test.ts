import { expect, test } from 'bun:test'
import { RequestError, Sync } from '@chkit/plugin-sync/effect'
import { Effect, Result } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import * as Api from '../generated/types.js'
import * as hand from '../hand.js'
import * as operation from '../operation.js'
import { base, checked, ProviderError } from '../provider.js'
import * as schema from '../schema.js'
import * as typed from '../typed.js'
import { fixture } from './fixture.js'

const page = { items: [{ id: '1' }] }
const reset = () => Object.assign(new Error('synthetic disconnect'), { code: 'ECONNRESET' })
const timeout = () => Object.assign(new Error('synthetic timeout'), { name: 'TimeoutError' })
const generated = Effect.flatMap(HttpClient.HttpClient, http =>
  Api.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(base))).listIssues(undefined))
const paid = Sync.requestEffect('paid.lookup', { replay: 'never' }, checked(generated))
const read = Sync.requestEffect('records.read', { replay: 'safe' }, generated)
const promise = (replay: 'safe' | 'never') => Sync.request('issues.list', {
  replay, mapError: () => new ProviderError({ reason: 'response' }),
}, async (_, fetch) => (await fetch(`${base}/issues`)).json())

for (const [name, client] of Object.entries({ hand, typed, operation, schema })) {
  test(`${name} retries mapped transport failures on safe reads only`, async () => {
    for (const failure of [reset, timeout]) {
      const safe = fixture(failure(), Response.json(page))
      expect(Result.getOrThrow(await safe.run(client.list()))).toEqual(page)
      expect(safe.requests).toHaveLength(2)
      expect(safe.retries).toEqual([undefined])
      const never = fixture(failure(), Response.json(page))
      expect(await never.run(client.charge(3))).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProviderError' } })
      expect(never.requests).toHaveLength(1)
      expect(never.retries).toEqual([])
    }
  })
}

test('unmapped generated and mapped Promise requests retain transport classification', async () => {
  for (const failure of [reset, timeout]) {
    const io = fixture(failure(), Response.json(page))
    expect(Result.getOrThrow(await io.run(read))).toEqual(page)
    expect(io.requests).toHaveLength(2)
    const no = fixture(failure(), Response.json(page))
    const raw = await no.run(Sync.requestEffect('paid.read', { replay: 'never' }, generated))
    expect(Result.isFailure(raw) && raw.failure).toBeInstanceOf(RequestError)
    expect(raw).toMatchObject({ failure: { classification: { kind: 'transient' } } })
    expect(no.requests).toHaveLength(1)
    const safe = fixture(failure(), Response.json(page))
    expect(Result.getOrThrow(await safe.run(promise('safe')))).toEqual(page)
    expect(safe.requests).toHaveLength(2)
    const never = fixture(failure(), Response.json(page))
    expect(await never.run(promise('never'))).toMatchObject({ failure: { _tag: 'ProviderError' } })
    expect(never.requests).toHaveLength(1)
  }
})

test('actual runtime 30s timeout is retried only when safe', async () => {
  const pending = (init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
  })
  const safe = fixture(pending, Response.json(page))
  const never = fixture(pending, Response.json(page))
  const started = performance.now()
  const [success, failure] = await Promise.all([safe.run(operation.list()), never.run(paid)])
  expect(performance.now() - started).toBeGreaterThanOrEqual(29000)
  expect(Result.getOrThrow(success)).toEqual(page)
  expect(safe.requests).toHaveLength(2)
  expect(safe.retries).toEqual([undefined])
  expect(failure).toMatchObject({ failure: { _tag: 'ProviderError' } })
  expect(never.requests).toHaveLength(1)
  expect(never.retries).toEqual([])
}, 45000)

test('paid GET refuses replay and redirects, including with a transient override', async () => {
  for (const response of [
    reset(), new Response('', { status: 503 }),
    new Response('slow', { status: 429, headers: { 'retry-after': '1' } }),
    new Response(null, { status: 307, headers: { location: `${base}/again` } }),
  ]) {
    const io = fixture(response, Response.json(page))
    const request = Sync.requestEffect('paid.lookup', { replay: 'never', classify: () => ({ kind: 'transient' }) }, checked(generated))
    expect(await io.run(request)).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProviderError' } })
    expect(io.requests).toHaveLength(1)
    expect(io.requests[0]?.method).toBe('GET')
    expect(io.requests[0]?.redirect).toBe('manual')
    expect(io.retries).toEqual([])
  }
})

test('default and manual preserve non-JSON 429 facts after mapping', async () => {
  for (const client of [schema, operation]) {
    const io = fixture(new Response('bad', { status: 429, headers: { 'Retry-After': '1' } }), Response.json(page))
    expect(Result.getOrThrow(await io.run(client.list()))).toEqual(page)
    expect(io.retries).toEqual([1000])
    expect(io.requests).toHaveLength(2)
  }
})

test('unread bodies are cancelled without cloning before the next attempt', async () => {
  const events: string[] = []
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('unread')) },
    cancel() { events.push('cancel') },
  }), { status: 503 })
  Object.defineProperty(response, 'clone', { value() { throw new Error('unexpected clone') } })
  const io = fixture(response, async () => {
    events.push('next')
    return Response.json(page)
  })
  expect(Result.getOrThrow(await io.run(operation.list()))).toEqual(page)
  expect(events).toEqual(['cancel', 'next'])
})
