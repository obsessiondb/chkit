import { expect, test } from 'bun:test'
import { setImmediate, setTimeout as sleep } from 'node:timers/promises'

import { createRequestQueue } from './request-queue.js'

test('a waiting request honours a pause extended while it waits', async () => {
  const queue = createRequestQueue(2)
  const signal = new AbortController().signal
  const started = performance.now()
  queue.pauseFor(30)
  const waiting = queue.run(async () => performance.now() - started, signal)
  await sleep(10)
  queue.pauseFor(120)
  expect(await waiting).toBeGreaterThanOrEqual(120)
})

test('an admission deadline does not interrupt an active attempt', async () => {
  const queue = createRequestQueue(1)
  const signal = new AbortController().signal
  const request = queue.run(async () => {
    await sleep(150)
    return 'admitted'
  }, signal, { at: performance.now() + 100, reason: new Error('retry deadline') })
  expect(await request).toBe('admitted')
})

test('partitions share a provider cap and all providers share the pipeline cap', async () => {
  const queue = createRequestQueue(2, { gmail: { maxConcurrent: 1 }, other: {} })
  const signal = new AbortController().signal
  const gmailRelease = Promise.withResolvers<void>()
  const otherRelease = Promise.withResolvers<void>()
  const started: string[] = []
  const gmailFirst = queue.forGroup('gmail', 'first').run(async () => {
    started.push('gmail first')
    await gmailRelease.promise
  }, signal)
  const gmailSecond = queue.forGroup('gmail', 'second').run(async () => {
    started.push('gmail second')
  }, signal)
  const otherFirst = queue.forGroup('other').run(async () => {
    started.push('other first')
    await otherRelease.promise
  }, signal)
  const otherSecond = queue.forGroup('other').run(async () => {
    started.push('other second')
  }, signal)

  await setImmediate()
  expect(started).toEqual(['gmail first', 'other first'])
  otherRelease.resolve()
  await otherSecond
  expect(started).toEqual(['gmail first', 'other first', 'other second'])
  gmailRelease.resolve()
  await Promise.all([gmailFirst, gmailSecond, otherFirst])
  expect(started).toEqual(['gmail first', 'other first', 'other second', 'gmail second'])
})

test('provider pacing sets start spacing across partitions without reserving pipeline capacity', async () => {
  const interval = 35
  const queue = createRequestQueue(3, { gmail: { minIntervalMs: interval }, other: {} })
  const signal = new AbortController().signal
  const starts: number[] = []
  const send = async () => { starts.push(performance.now()) }
  const gmail = ['first', 'second', 'third'].map((key) => queue.forGroup('gmail', key).run(send, signal))
  await queue.forGroup('other').run(async () => { expect(starts).toHaveLength(1) }, signal)
  await Promise.all(gmail)
  expect(starts).toHaveLength(3)
  expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBeGreaterThanOrEqual(interval - 1)
  expect((starts[2] ?? 0) - (starts[1] ?? 0)).toBeGreaterThanOrEqual(interval - 1)
})

test('an unknown request group cannot silently bypass provider limits', () => {
  const queue = createRequestQueue(2, { gmail: {} })
  expect(() => queue.forGroup('other')).toThrow('No request limit is defined for group "other".')
})

test.each([
  [{ 'invalid/group': {} }, 'Request group ids'],
  [{ gmail: { maxConcurrent: 0 } }, 'maxConcurrent must be a positive integer'],
  [{ gmail: { minIntervalMs: -1 } }, 'minIntervalMs must be a nonnegative integer'],
] as const)('rejects invalid request limits %j', (limits, error) => {
  expect(() => createRequestQueue(2, limits)).toThrow(error)
})

test('an ungrouped partition cooldown preserves capacity for other keys', async () => {
  const queue = createRequestQueue(1)
  const signal = new AbortController().signal
  const paused = queue.forPartition('paused')
  paused.pauseFor(1_000)
  const unavailable = { at: performance.now() + 50, reason: new Error('key is cooling down') }
  await expect(paused.run(async () => 'too early', signal, unavailable)).rejects.toThrow('key is cooling down')
  await expect(queue.forPartition('other').run(async () => 'admitted', signal, unavailable)).resolves.toBe('admitted')
})
