import { expect, test } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Data, Effect, Exit, Option } from 'effect'

import { Sync } from './effect.js'
import { runIngestion } from './executor.js'
import { definePipeline, selectStreams } from './registry.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'
import type { AnyStreamDefinition } from './types.js'

const destination = rawTable({ database: 'test', name: 'native' })
class ReaderFailed extends Data.TaggedError('ReaderFailed')<{ message: string }> {}

function setup(streams: readonly AnyStreamDefinition[], maxDurationMs: number) {
  const journal = createMemoryJournal()
  const sink = createMemoryDestination()
  const selected = selectStreams([definePipeline({ id: 'cleanup', streams, maxStreams: 1 })], [])
  return {
    journal,
    sink,
    result: runIngestion({ selected, backfill: undefined }, { journal, destination: sink, maxDurationMs }),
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
