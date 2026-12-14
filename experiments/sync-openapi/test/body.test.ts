import { expect, test } from 'bun:test'
import { type RequestError, Sync } from '@chkit/plugin-sync/effect'
import { Effect, Result } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import * as Api from '../generated/types.js'
import { base, checked } from '../provider.js'
import { fixture } from './fixture.js'

const page = { items: [{ id: 'ok' }] }
const chunk = new TextEncoder().encode('{"items":[')
const generated = Effect.flatMap(HttpClient.HttpClient, http =>
  Api.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(base))).listIssues(undefined))

for (const replay of ['safe', 'never'] as const) {
  test(`${replay} complete invalid JSON does not replay`, async () => {
    const io = fixture(new Response(chunk), Response.json(page))
    const result = await io.run(Sync.requestEffect('issues.list', { replay }, checked(generated)))
    expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProviderError' } })
    expect(io.requests).toHaveLength(1)
    expect(io.retries).toEqual([])
  })

  for (const partial of [false, true]) {
    for (const mapped of [false, true]) {
      test(`${replay} HTTP 200 reset after ${Number(partial)} chunks, mapped=${mapped}`, async () => {
        const io = fixture(disconnect(200, partial), Response.json(page))
        const observed: RequestError[] = []
        const options = {
          replay,
          classify(_: unknown, facts: RequestError) {
            observed.push(facts)
            return facts.classification
          },
        }
        const result = mapped
          ? await io.run(Sync.requestEffect('issues.list', options, checked(generated)))
          : await io.run(Sync.requestEffect('issues.list', options, generated))
        expect(io.requests).toHaveLength(replay === 'safe' ? 2 : 1)
        expect(io.retries).toEqual(replay === 'safe' ? [undefined] : [])
        if (replay === 'safe') expect(result).toMatchObject({ _tag: 'Success', success: page })
        else expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: mapped ? 'ProviderError' : 'RequestError' } })
        expect(observed.map(fact => [fact.status, fact.classification.kind])).toEqual([[200, 'transient']])
      })
    }
  }

  for (const manual of [false, true]) {
    test(`${replay} HTTP 429 with broken body retains Retry-After, manual=${manual}`, async () => {
      const io = fixture(disconnect(429, true), Response.json(page))
      const observed: RequestError[] = []
      const options = {
        replay,
        classify(_: unknown, facts: RequestError) {
          observed.push(facts)
          return facts.classification
        },
      }
      const result = manual
        ? await io.run(Sync.requestEffect('issues.list', { ...options, status: 'manual' }, checked(generated)))
        : await io.run(Sync.requestEffect('issues.list', options, checked(generated)))
      expect(observed).toMatchObject([{ status: 429, retryAfterMs: 1000, classification: { kind: 'rate_limited' } }])
      expect(io.requests).toHaveLength(replay === 'safe' ? 2 : 1)
      expect(io.retries).toEqual(replay === 'safe' ? [1000] : [])
      if (replay === 'safe') expect(result).toMatchObject({ _tag: 'Success', success: page })
      else expect(Result.isFailure(result)).toBe(true)
    })
  }

  test(`${replay} host interruption while awaiting the rest of the body`, async () => {
    const controller = new AbortController()
    const waiting = Promise.withResolvers<void>()
    let aborted = false
    const io = fixture(async ({ signal }) => {
      let sent = false
      return new Response(new ReadableStream({
        start(stream) {
          signal?.addEventListener('abort', () => {
            aborted = true
            stream.error(signal.reason)
          }, { once: true })
        },
        pull(stream) {
          if (sent) waiting.resolve()
          else {
            sent = true
            stream.enqueue(chunk)
          }
        },
      }, { highWaterMark: 0 }))
    }, Response.json(page))
    const running = io.run(Sync.requestEffect('issues.list', { replay }, checked(generated)), controller.signal)
    await waiting.promise
    controller.abort()
    await expect(running).rejects.toThrow('cancelled')
    expect(aborted).toBe(true)
    expect(io.requests).toHaveLength(1)
    expect(io.retries).toEqual([])
  })
}

function disconnect(status: number, partial: boolean) {
  let sent = false
  return new Response(new ReadableStream({
    pull(controller) {
      if (partial && !sent) {
        sent = true
        controller.enqueue(chunk)
      } else {
        controller.error(Object.assign(new Error('disconnect'), { code: 'ECONNRESET' }))
      }
    },
  }, { highWaterMark: 0 }), { status, headers: status === 429 ? { 'retry-after': '1' } : {} })
}
