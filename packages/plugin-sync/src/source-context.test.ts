import { expect, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'

import { classifyFailure, HttpError } from './errors.js'
import { createRequestQueue } from './request-queue.js'
import { createSourceServices, nativeRequests, RequestRejected, type SourceServicesInput } from './source-context.js'

const url = (path: string) => `https://api.example.test/${path}`
const originalFailure = (cause: unknown) => ({ error: cause, classification: classifyFailure(cause) })

test.each(['legacy', 'native'] as const)('a terminal %s 429 pauses requests already waiting for the permit', async (mode) => {
  const started = Promise.withResolvers<void>()
  const fail = Promise.withResolvers<void>()
  const cooldown = 35
  const limited = HttpError.withStatus(new Response(''), 429, { retryAfterMs: cooldown })
  const queue = createRequestQueue(1)
  const retries: string[] = []
  const first = context({ queue, retry: { maxRetryTime: 0 }, onRetry: () => { retries.push('retry') } })
  const second = context({ queue })
  let limitedAt = 0
  const rateLimit = async () => {
    started.resolve()
    await fail.promise
    limitedAt = performance.now()
    throw limited
  }

  const rejected = mode === 'legacy'
    ? first.attempt(rateLimit).catch((error: unknown) => error)
    : first[nativeRequests].request('fixture.read', { replay: 'never', classify: originalFailure }, rateLimit)
      .catch((error: unknown) => error)
  await started.promise
  const waiting = second.attempt(async () => performance.now())
  fail.resolve()

  const error = await rejected
  expect(error instanceof RequestRejected ? error.error : error).toBe(limited)
  expect((await waiting) - limitedAt).toBeGreaterThanOrEqual(cooldown)
  expect(retries).toEqual([])
})

test('a nested pagination wrapper cannot run two concurrent requests under one permit', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const calls: string[] = []
  const source = context({ fetch: async (url) => {
    calls.push(new URL(url).pathname)
    entered.resolve()
    await release.promise
    return Response.json({ ok: true })
  } })
  const failed = source.attempt(async () => Promise.all([
    source.attempt(() => source.fetch(url('first'))),
    source.fetch(url('bypass')),
  ])).catch((error: unknown) => error)
  await entered.promise

  const waiting = source.fetch(url('waiting'))
  await setImmediate()
  expect(calls).toEqual(['/first'])
  release.resolve()

  expect(await failed).toMatchObject({ message: 'Concurrent requests inside one attempt are unsupported.' })
  expect(await (await waiting).json()).toEqual({ ok: true })
  expect(calls).toEqual(['/first', '/waiting'])
})

test('a detached legacy request cannot reuse a completed attempt', async () => {
  const release = Promise.withResolvers<void>()
  let calls = 0
  const source = context({ fetch: async () => { calls += 1; return Response.json({}) } })
  const done = Promise.withResolvers<unknown>()
  await source.attempt(async () => {
    void release.promise.then(() => source.fetch(url('detached'))).then(done.resolve, done.resolve)
  })
  release.resolve()
  expect(await done.promise).toMatchObject({ message: 'Request attempt has ended.' })
  expect(calls).toBe(0)
})

test('native interruption aborts the injected transport and keeps in-flight IO counted until it settles', async () => {
  const interruption = new AbortController()
  const waitInterruption = new AbortController()
  const reason = new Error('reader interrupted')
  const transportStarted = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const calls: string[] = []
  const source = context({ fetch: async (url, init) => {
    calls.push(new URL(url).pathname)
    if (calls.length === 1 && init?.signal) {
      transportStarted.resolve(init.signal)
      await release.promise
    }
    return Response.json({})
  } })
  const requests = source[nativeRequests]
  const active = requests.request('fixture.read', { replay: 'safe', classify: originalFailure },
    (_, fetch) => fetch(url('active')), interruption.signal).catch((error: unknown) => error)
  const signal = await transportStarted.promise
  const cancelled = requests.fetchRequest(url('cancelled'), { signal: waitInterruption.signal }, { replay: 'safe' })
    .catch((error: unknown) => error)
  const waiting = source.fetch(url('waiting'))
  interruption.abort(reason)
  waitInterruption.abort(reason)

  expect(await active).toBe(reason)
  expect(await cancelled).toBe(reason)
  expect(signal.aborted).toBe(true)
  await setImmediate()
  expect(calls).toEqual(['/active'])
  expect(await context().attempt(async () => 'independent quota')).toBe('independent quota')
  release.resolve()
  expect((await waiting).status).toBe(200)
  expect(calls).toEqual(['/active', '/waiting'])
})

test('a failed native attempt aborts its transport while the retry waits for it to settle', async () => {
  const busy = new Error('provider busy')
  const transportStarted = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const source = context({
    retry: { retries: 1, minTimeout: 0 },
    fetch: async (_url, init) => {
      if (!init?.signal) throw new Error('Missing transport signal')
      transportStarted.resolve(init.signal)
      await release.promise
      return Response.json({})
    },
  })
  let attempts = 0
  const request = source[nativeRequests].request('fixture.read', {
    replay: 'safe',
    classify: (error) => ({ error, classification: { kind: 'transient' } }),
  }, async (signal, fetch) => {
    attempts += 1
    if (attempts === 1) {
      void fetch(url('detached'))
      await transportStarted.promise
      throw busy
    }
    expect(signal.aborted).toBe(false)
    return 'retried'
  })

  const signal = await transportStarted.promise
  await setImmediate()
  const reasonBeforeRelease = signal.reason
  const attemptsBeforeRelease = attempts
  release.resolve()

  expect(await request).toBe('retried')
  expect(reasonBeforeRelease).toBe(busy)
  expect(attemptsBeforeRelease).toBe(1)
  expect(attempts).toBe(2)
})

test('a retry journal failure bypasses provider classification and stops before the next request', async () => {
  const unavailable = new Error('provider busy')
  const appendFailure = new Error('retry journal unavailable')
  const classified: unknown[] = []
  const sent: AbortSignal[] = []
  const source = context({ retry: { retries: 1, minTimeout: 0 }, onRetry: () => { throw appendFailure } })
  const result = source[nativeRequests].request('fixture.read', {
    replay: 'safe', classify: (cause) => {
      classified.push(cause)
      return { error: 'busy', classification: { kind: 'transient' } }
    },
  }, async (signal) => {
    sent.push(signal)
    throw unavailable
  })
  await expect(result).rejects.toBe(appendFailure)
  expect(classified).toEqual([unavailable])
  expect(sent).toHaveLength(1)
})

test.each([
  ['fixture.read', 'fixture.read'],
  ['GET /v2/objects', 'GET /v2/objects'],
  ['GET /v2/objects?token=secret', 'request'],
  ['https://example.test/v2/objects', 'request'],
] as const)('a native retry records a safe label for %s', async (label, expected) => {
  const labels: Array<string | undefined> = []
  const signals: AbortSignal[] = []
  const source = context({
    retry: { retries: 1, minTimeout: 0 },
    onRetry: (_context, _delay, options) => { labels.push(options?.label) },
  })
  const result = await source[nativeRequests].request(label, {
    replay: 'safe', classify: () => ({ error: 'provider busy', classification: { kind: 'transient' } }),
  }, async (signal) => {
    signals.push(signal)
    if (signals.length === 1) throw new Error('provider busy')
    return 'ok'
  })
  expect(result).toBe('ok')
  expect(labels).toEqual([expected])
  expect(signals).toHaveLength(2)
  expect(signals[0]).not.toBe(signals[1])
})

test('a cooldown received after retry reporting began still respects the request retry deadline', async () => {
  const queue = createRequestQueue(1)
  const reporting = Promise.withResolvers<void>()
  const reported = Promise.withResolvers<void>()
  const original = HttpError.withStatus(new Response(''), 503)
  const siblingLimit = HttpError.withStatus(new Response(''), 429, { retryAfterMs: 60_000 })
  const source = context({ queue, retry: { retries: 1, minTimeout: 0, maxRetryTime: 10_000 }, onRetry: () => {
    reporting.resolve()
    return reported.promise
  } })
  let calls = 0
  const result = source.attempt(async () => { calls += 1; throw original }).catch((error: unknown) => error)
  await reporting.promise
  await expect(context({ queue }).attempt(async () => { throw siblingLimit })).rejects.toBe(siblingLimit)
  reported.resolve()
  expect(await result).toBe(original)
  expect(calls).toBe(1)
})

test('a retry deadline expires while an uncooperative sibling still owns the only permit', async () => {
  const queue = createRequestQueue(1)
  const blocker = context({ queue })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const original = HttpError.withStatus(new Response(''), 503)
  const source = context({ queue, retry: { retries: 1, minTimeout: 0, maxRetryTime: 100 }, onRetry: () => {
    void blocker.attempt(async () => {
      entered.resolve()
      await release.promise
    })
    return entered.promise
  } })
  let calls = 0
  const result = source.attempt(async () => { calls += 1; throw original }).catch((error: unknown) => error)
  await entered.promise
  expect(await result).toBe(original)
  release.resolve()
  await blocker.attempt(async () => undefined)
  expect(calls).toBe(1)
})

function context(overrides: Partial<SourceServicesInput> = {}) {
  return createSourceServices({
    signal: new AbortController().signal,
    fetch: async () => Response.json({}),
    retry: { retries: 0 },
    queue: createRequestQueue(1),
    onRetry: () => undefined,
    ...overrides,
  })
}
