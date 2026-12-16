import { expect, test } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Data, Effect, Exit, Option, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { AbortError } from 'p-retry'

import { Sync } from './effect.js'
import { runIngestion } from './executor.js'
import { definePipeline, selectStreams } from './registry.js'
import { createMemoryDestination, createMemoryJournal, createReadContext } from './testing.js'
import type { AnyStreamDefinition } from './types.js'

const destination = rawTable({ database: 'test', name: 'native' })
class ReaderFailed extends Data.TaggedError('ReaderFailed')<{ message: string }> {}

function setup(
  streams: readonly AnyStreamDefinition[],
  maxDurationMs: number,
  signal?: AbortSignal,
  journal = createMemoryJournal(),
  log?: (message: string) => void,
) {
  const sink = createMemoryDestination()
  const selected = selectStreams([definePipeline({ id: 'cleanup', streams, maxStreams: 1 })], [])
  return {
    journal,
    sink,
    result: runIngestion({ selected, backfill: undefined }, { journal, destination: sink, maxDurationMs, signal, log }),
  }
}

test.each(['failed', 'eof'] as const)('a native reader at %s releases its stream permit after a hung scope finalizer', async (ending) => {
  const finalizerExit = Promise.withResolvers<Exit.Exit<unknown, unknown>>()
  const blockFinalizer = Promise.withResolvers<void>()
  const failure = new ReaderFailed({ message: 'typed reader failure' })
  const stalled = Sync.defineStream({
    id: 'stalled', destination,
    read: ({ emit }) => Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.void, (_, exit) => Effect.promise(() => {
        finalizerExit.resolve(exit)
        return blockFinalizer.promise
      }))
      yield* emit([{ id: 'pending', raw: {} }])
      if (ending === 'failed') return yield* Effect.fail(failure)
    }),
  })
  const sibling = Sync.defineStream({
    id: 'sibling', destination,
    read: ({ emit }) => emit([{ id: 'sibling', raw: {} }]),
  })
  const { result, journal, sink } = setup([stalled, sibling], 8_000)
  const exit = await finalizerExit.promise
  try {
    if (ending === 'failed') expect(Option.getOrThrow(Exit.findErrorOption(exit))).toBe(failure)
    else expect(Exit.isSuccess(exit)).toBe(true)
    expect((await result).streams).toMatchObject([
      { outcome: 'failed', error: ending === 'failed' ? failure.message : expect.stringContaining('reader cleanup timed out') },
      { outcome: 'succeeded', rows: 1 },
    ])
    expect(sink.tables.get('test.native')?.map((row) => row.id)).toEqual(['sibling'])
    expect(journal.events.find((event) => event.namespaceId === 'stalled' && event.eventKind === 'work_finished')?.workState).toBe('failed')
  } finally {
    blockFinalizer.resolve()
  }
}, 16_000)

test('EOF awaits cooperative cleanup before it flushes the final batch', async () => {
  const finalizing = Promise.withResolvers<void>()
  const permitRelease = Promise.withResolvers<void>()
  const stream = Sync.defineStream({
    id: 'eof', destination,
    read: ({ emit }) => Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.void, () => Effect.promise(() => {
        finalizing.resolve()
        return permitRelease.promise
      }))
      yield* emit([{ id: 'last', raw: {} }])
    }),
  })
  const { result, journal, sink } = setup([stream], 8_000)
  await finalizing.promise
  expect(sink.tables.size).toBe(0)
  expect(journal.events.some((event) => event.eventKind === 'work_finished')).toBe(false)
  permitRelease.resolve()
  expect((await result).streams).toMatchObject([{ outcome: 'succeeded', rows: 1 }])
})

test('a deadline during cleanup retains an already reported reader failure', async () => {
  const blockFinalizer = Promise.withResolvers<void>()
  const finalizing = Promise.withResolvers<void>()
  const stream = Sync.defineStream({
    id: 'failure-before-deadline', destination,
    read: () => Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.void, () => Effect.promise(() => {
        finalizing.resolve()
        return blockFinalizer.promise
      }))
      return yield* Effect.fail(new ReaderFailed({ message: 'failed before cleanup' }))
    }),
  })
  const { result, journal } = setup([stream], 1_500)
  await finalizing.promise
  try {
    expect((await result).streams).toMatchObject([{ outcome: 'failed', error: 'failed before cleanup' }])
    expect(journal.events.find((event) => event.eventKind === 'work_finished')?.workState).toBe('failed')
  } finally {
    blockFinalizer.resolve()
  }
}, 15_000)

test.each(['cancel', 'deadline', 'budget', 'load failure'] as const)('native %s unwinds the body before releasing its scope resources', async (mode) => {
  const controller = new AbortController()
  const active = Promise.withResolvers<void>()
  const unwinding = Promise.withResolvers<void>()
  const finishUnwind = Promise.withResolvers<void>()
  const order: string[] = []
  const openDuringUnwind: boolean[] = []
  let open = false
  const stream = Sync.defineStream({
    id: 'interrupted', destination,
    ...(mode === 'budget' ? { budget: { maxChunks: 1 } } : {}),
    ...(mode === 'load failure' ? { loader: () => { throw new Error('fixture load failed') } } : {}),
    read: ({ emit }) => Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => { open = true }),
        () => Effect.sync(() => { open = false; order.push('scope release') }),
      )
      yield* Effect.gen(function* () {
        active.resolve()
        if (mode === 'budget' || mode === 'load failure') yield* emit([{ id: 'page', raw: {} }], { id: 'page' })
        yield* Effect.never
      }).pipe(Effect.ensuring(Effect.promise(async () => {
        order.push('body cleanup starts')
        openDuringUnwind.push(open)
        unwinding.resolve()
        await finishUnwind.promise
        openDuringUnwind.push(open)
        order.push('body cleanup ends')
      })))
    }),
  })
  const terminal = Promise.withResolvers<void>()
  const journal = createMemoryJournal()
  const append = journal.append.bind(journal)
  journal.append = async (events) => {
    await append(events)
    if (events.some((event) => event.eventKind === 'work_finished')) terminal.resolve()
  }
  const { result } = setup([stream], mode === 'deadline' ? 750 : 8_000, controller.signal, journal)
  const outcome = mode === 'cancel' ? 'cancelled' : mode === 'load failure' ? 'failed' : 'budget_exhausted'

  await active.promise
  if (mode === 'cancel') controller.abort(new DOMException('fixture cancellation', 'AbortError'))
  await Promise.all([unwinding.promise, terminal.promise])
  finishUnwind.resolve()

  expect((await result).streams).toMatchObject([{
    outcome,
    rows: mode === 'budget' ? 1 : 0,
    ...(mode === 'load failure' ? { error: 'fixture load failed' } : {}),
  }])
  expect(openDuringUnwind).toEqual([true, true])
  expect(order).toEqual(['body cleanup starts', 'body cleanup ends', 'scope release'])
  expect(journal.events.find((event) => event.eventKind === 'work_finished')?.workState).toBe(outcome)
}, 12_000)

test('a stuck body releases its stream slot after the shutdown grace and keeps its scope open until unwind', async () => {
  const bodyBlocked = Promise.withResolvers<void>()
  const unblock = Promise.withResolvers<void>()
  const lateWarning = Promise.withResolvers<string>()
  const order: string[] = []
  const stalled = Sync.defineStream({
    id: 'stuck-body', destination,
    loader: (ctx) => ({
      ctx,
      async write() {
        await bodyBlocked.promise
        throw new AbortError('fixture load failed')
      },
      async finalize() { throw new Error('unexpected finalize') },
      async abort() {},
    }),
    read: ({ emit }) => Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => {
        order.push('scope release')
        throw new Error('late release failure')
      }))
      yield* emit([{ id: 'page', raw: {} }], { id: 'page' })
      yield* Effect.uninterruptible(Effect.promise(async () => {
        bodyBlocked.resolve()
        await unblock.promise
        order.push('body finished')
      }))
    }),
  })
  const sibling = Sync.defineStream({
    id: 'available-sibling', destination,
    read: ({ emit }) => emit([{ id: 'sibling', raw: {} }]),
  })
  const { result } = setup([stalled, sibling], 8_000, undefined, undefined, (message) => {
    if (message.startsWith('Native Sync reader cleanup failed:')) lateWarning.resolve(message)
  })
  await bodyBlocked.promise
  try {
    expect((await result).streams).toMatchObject([
      { outcome: 'failed', error: 'fixture load failed' },
      { outcome: 'succeeded', rows: 1 },
    ])
    expect(order).toEqual([])
  } finally {
    unblock.resolve()
  }

  expect(await lateWarning.promise).toBe('Native Sync reader cleanup failed: late release failure')
  expect(order).toEqual(['body finished', 'scope release'])
}, 12_000)

test('EOF cleanup failure keeps its cause in the stream result and journal', async () => {
  const stream = Sync.defineStream({
    id: 'cleanup-defect', destination,
    read: ({ emit }) => Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.void, () => Effect.die(new Error('socket close failed: ECONNRESET')))
      yield* emit([{ id: 'pending', raw: {} }])
    }),
  })
  const { result, journal, sink } = setup([stream], 8_000)
  const error = 'Native Sync reader cleanup failed: socket close failed: ECONNRESET'
  expect((await result).streams).toMatchObject([{ outcome: 'failed', error, rows: 0 }])
  expect(journal.events.find((event) => event.eventKind === 'work_finished')).toMatchObject({
    workState: 'failed',
    detail: { error },
  })
  expect(sink.tables.size).toBe(0)
})

const cleanupUrl = 'https://private.example.test/private-id?token=private-key'
const cleanupClient = HttpClient.filterStatusOk(HttpClient.make(request =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response('private-body', { status: 404 })))))
const httpCleanup = cleanupClient.get(cleanupUrl).pipe(Effect.orDie, Effect.asVoid)

test.each([
  ['http', 'eof'], ['http', 'failed'], ['http', 'late'], ['http', 'mixed'],
  ['manual', 'eof'], ['schema', 'eof'], ['schema', 'failed'], ['schema', 'late'],
] as const)('reader cleanup redacts %s defects at %s', async (source, mode) => {
  const logs: string[] = []
  const warned = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const stream = Sync.defineStream({
    id: 'release', destination,
    read: () => Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.gen(function* () {
        if (mode === 'late') yield* Effect.promise(() => release.promise)
        if (mode === 'mixed') return yield* httpCleanup.pipe(Effect.ensuring(Effect.die(new Error('second cleanup error'))))
        if (source === 'manual') {
          yield* Sync.requestEffect('items.close', { replay: 'never', status: 'manual' },
            HttpClient.get(cleanupUrl).pipe(Effect.flatMap(response => response.json))).pipe(Effect.orDie)
        } else if (source === 'schema') {
          yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Number))({
            'private@example.test': 'private-invalid',
          }).pipe(Effect.orDie)
        } else yield* httpCleanup
      }))
      if (mode === 'failed') return yield* Effect.fail(new Error('original failure'))
    }),
  })
  const selected = selectStreams([definePipeline({ id: 'cleanup', streams: [stream] })], [])
  const journal = createMemoryJournal()
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: createMemoryDestination(), fetch: async () => new Response('private-invalid-json'),
    log: message => {
      logs.push(message)
      if (message.startsWith('Native Sync reader cleanup failed:')) warned.resolve()
    },
  })
  release.resolve()
  if (mode === 'late') await warned.promise
  expect(JSON.stringify({ result, events: journal.events, logs })).not.toContain('private')
  const messages = {
    manual: 'Sync could not decode the HTTP 200 response.',
    schema: 'The native Sync reader failed schema validation.',
    http: 'Sync request failed (HTTP 404).',
  }
  const warning = `Native Sync reader cleanup failed: ${messages[source]}`
  expect(logs).toContain(warning)
  const error = mode === 'failed' ? 'original failure' : mode === 'late' ? 'Native Sync reader cleanup timed out.' : warning
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', error })
  expect(journal.events.find(event => event.eventKind === 'work_finished')?.detail).toMatchObject({ error })
}, 12_000)

test('reader cleanup attaches only the sanitized HTTP error as its cause', async () => {
  const stream = Sync.defineStream({
    id: 'release', destination, read: () => Effect.addFinalizer(() => httpCleanup),
  })
  const context = createReadContext<undefined, undefined>({ selection: undefined, fetch: async () => new Response() })
  await expect(stream.read(context)[Symbol.asyncIterator]().next()).rejects.toMatchObject({
    cause: { _tag: 'RequestError', status: 404, message: 'Sync request failed (HTTP 404).' },
  })
})
