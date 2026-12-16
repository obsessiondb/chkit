import { expect, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'

import { rawTable } from '@chkit/core'
import { Effect } from 'effect'

import { Sync } from './effect.js'
import { classifyFailure, HttpError } from './errors.js'
import { runIngestion } from './executor.js'
import { definePipeline, selectStreams } from './registry.js'
import { createRequestQueue } from './request-queue.js'
import { createSourceServices, nativeRequests, RequestRejected, type SourceServicesInput } from './source-context.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'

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

test.each(['group', 'partition'] as const)('a mapped provider 429 publishes the %s cooldown without blocking other work', async (scope) => {
  const scheduler = createRequestQueue(1, { gmail: {}, other: {} })
  const cooldownKey = scope === 'partition' ? 'mailbox-a' : undefined
  const source = context({ queue: scheduler.forGroup('gmail', cooldownKey) })
  const limited = HttpError.withStatus(new Response(''), 429, { retryAfterMs: 60_000 })
  const providerError = new Error('quota exceeded')
  const classify = (cause: unknown) => ({
    error: cause,
    classification: classifyFailure(cause === providerError ? limited : cause),
  })
  await expect(source[nativeRequests].request('gmail.read', { replay: 'never', classify }, async () => {
    throw providerError
  })).rejects.toMatchObject({ error: providerError })

  const waiting = scheduler.forGroup('gmail', 'mailbox-a')
  const other = scope === 'partition' ? scheduler.forGroup('gmail', 'mailbox-b') : scheduler.forGroup('other')
  const cancel = new AbortController()
  const reason = new Error('cancelled')
  let called = false
  const blocked = waiting.run(async () => { called = true }, cancel.signal).catch((error: unknown) => error)
  const healthy = await other.run(async () => 'admitted', cancel.signal, {
    at: performance.now() + 500,
    reason: new Error('unrelated request was held by cooldown'),
  })
  cancel.abort(reason)
  expect(healthy).toBe('admitted')
  expect(await blocked).toBe(reason)
  expect(called).toBe(false)
})

test('a retry that cannot start within its provider pace preserves the original failure', async () => {
  const scheduler = createRequestQueue(1, { gmail: { minIntervalMs: 60_000 } })
  const source = context({
    queue: scheduler.forGroup('gmail'),
    retry: { retries: 2, maxRetryTime: 500, minTimeout: 0 },
  })
  const unavailable = HttpError.withStatus(new Response(''), 503)
  let calls = 0
  await expect(source.attempt(async () => { calls += 1; throw unavailable })).rejects.toBe(unavailable)
  expect(calls).toBe(1)
})

test('native partition fibers share provider pacing while a mailbox-specific quota only fails its own reader', async () => {
  const starts: Array<{ key: string; time: number }> = []
  const firstSent = Promise.withResolvers<void>()
  const minIntervalMs = 30
  const stream = Sync.definePartitionedStream({
    id: 'gmail.quota',
    destination: rawTable({ database: 'test', name: 'mail' }),
    partitions: { keys: ['first', 'second'], maxKeys: 2, requestGroup: 'gmail', cooldown: 'partition' },
    read: ({ partitionKey, commit }) => Effect.gen(function* () {
      if (partitionKey === 'second') yield* Effect.promise(() => firstSent.promise)
      yield* Sync.request('gmail.read', { replay: 'never', classify: originalFailure }, async () => {
        starts.push({ key: partitionKey, time: performance.now() })
        if (partitionKey === 'first') {
          firstSent.resolve()
          throw HttpError.withStatus(new Response(''), 429, { retryAfterMs: 60_000 })
        }
      })
      yield* commit([{ id: partitionKey, raw: {} }], { id: 'first-page', state: undefined })
    }),
  })
  const selected = selectStreams([definePipeline({
    id: 'mail', streams: [stream], maxStreams: 2, maxFetches: 2, requestLimits: { gmail: { maxConcurrent: 1, minIntervalMs } },
  })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal: createMemoryJournal(), destination: createMemoryDestination(), maxDurationMs: 1000,
  })

  expect(starts.map(({ key }) => key)).toEqual(['first', 'second'])
  expect((starts[1]?.time ?? 0) - (starts[0]?.time ?? 0)).toBeGreaterThanOrEqual(minIntervalMs - 1)
  expect(result).toMatchObject({ ok: false, streams: [
    { partitionKey: 'first', outcome: 'failed', rows: 0, checkpointVersion: 0 },
    { partitionKey: 'second', outcome: 'succeeded', rows: 1 },
  ] })
})

test('a native quota group meters every call through the bound transport', async () => {
  const queue = createRequestQueue(1, { gmail: { minIntervalMs: 1 } }).forGroup('gmail')
  const sent: string[] = []
  const source = context({
    queue, oneFetchPerAttempt: true,
    fetch: async (url) => { sent.push(String(url)); return new Response('ok') },
  })
  await expect(source[nativeRequests].request('gmail.read', { replay: 'safe', classify: originalFailure }, async (_signal, fetch) => {
    await fetch(url('first'))
    await fetch(url('second'))
  })).rejects.toThrow('only once per attempt')
  expect(sent).toEqual([url('first')])
})

test('two pipelines cannot independently schedule the same named quota group', async () => {
  const pipelines = ['first', 'second'].map((id) => {
    const stream = Sync.definePartitionedStream({
      id: `mail.${id}`,
      destination: rawTable({ database: 'test', name: 'mail' }),
      partitions: { keys: [id], maxKeys: 1, requestGroup: 'gmail' },
      read: () => Effect.die('invalid quota assignment must fail before reading'),
    })
    return definePipeline({ id, streams: [stream], requestLimits: { gmail: { minIntervalMs: 30 } } })
  })
  const error = 'Request group "gmail" occurs in pipelines "first" and "second".'
  expect(() => selectStreams(pipelines, ['pipeline:first'])).toThrow(error)

  const selected = pipelines.flatMap((pipeline) => selectStreams([pipeline], []))
  const journal = createMemoryJournal()
  await expect(runIngestion({ selected, backfill: undefined }, { journal, destination: createMemoryDestination() })).rejects.toThrow(error)
  expect(journal.events).toEqual([])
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
