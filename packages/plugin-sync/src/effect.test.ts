import { expect, test } from 'bun:test'

import { p, query, rawTable } from '@chkit/core'
import { Effect, Schema, Stream } from 'effect'
import { z } from 'zod'

import { Sync } from './effect.js'
import { runIngestion, type ExecutionEnv } from './executor.js'
import { cursorState } from './incremental.js'
import { definePipeline, defineStream, selectStreams } from './registry.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'
import type { AnyStreamDefinition } from './types.js'

const destination = rawTable({ database: 'test', name: 'native' })
const incremental = Sync.cursorState({ id: 'test.cursor', version: 1, schema: Schema.Struct({ position: Schema.Number }) })

function run(streams: readonly AnyStreamDefinition[], env: Partial<ExecutionEnv> = {}) {
  return runIngestion({
    selected: selectStreams([definePipeline({ id: 'test', streams, maxFetches: 1 })], []),
    backfill: undefined,
  }, { destination: createMemoryDestination(), journal: createMemoryJournal(), ...env })
}

test('checkpoint resumes after covering rows and the confirmed journal append', async () => {
  const journal = createMemoryJournal()
  const append = journal.append.bind(journal)
  const order: string[] = []
  const batchEntered = Promise.withResolvers<void>()
  const admitCommit = Promise.withResolvers<void>()
  journal.append = async (events) => {
    if (events.some((event) => event.eventKind === 'batch_committed')) {
      order.push('journal started')
      batchEntered.resolve()
      await admitCommit.promise
      order.push('journal confirmed')
    }
    await append(events)
  }
  const stream = Sync.defineStream({
    id: 'barrier', destination, incremental,
    read: ({ emit, checkpoint }) => Effect.gen(function* () {
      yield* Stream.runForEach(Stream.make('a', 'b'), (id) => emit([{ id, raw: { id } }]))
      yield* checkpoint({ position: 2 })
      order.push('reader resumed')
    }),
  })
  const result = run([stream], { journal, destination: { async insert() { order.push('inserted') } } })
  await batchEntered.promise
  expect(order).toEqual(['inserted', 'journal started'])
  expect((await journal.readCheckpoint(stream.id)).version).toBe(0)
  admitCommit.resolve()
  expect((await result).streams[0]).toMatchObject({ outcome: 'succeeded', rows: 2, batches: 1, checkpointVersion: 1 })
  expect(order).toEqual(['inserted', 'journal started', 'journal confirmed', 'reader resumed'])
})

test.each(['native', 'generator'] as const)('%s snapshots candidate state before reader read-ahead can mutate it', async (kind) => {
  const journal = createMemoryJournal()
  const mutated = Promise.withResolvers<void>()
  const bookmark = { position: 1 }
  const metadata = { id: 'snapshot', destination, incremental, batchSize: 1 }
  const stream = kind === 'native'
    ? Sync.defineStream({ ...metadata, read: ({ emit }) => Effect.gen(function* () {
      yield* emit([{ id: 'a', raw: {} }], { state: bookmark })
      bookmark.position = 99
      mutated.resolve()
    }) })
    : defineStream({ ...metadata, incremental: cursorState({ id: 'test.cursor', version: 1, parse: (raw) => raw }), async *read() {
      yield { rows: [{ id: 'a', raw: {} }], state: bookmark }
      bookmark.position = 99
      mutated.resolve()
    } })
  expect((await run([stream], { journal, destination: { async insert() { await mutated.promise } } })).ok).toBe(true)
  expect((await journal.readCheckpoint(stream.id)).envelope?.state).toEqual({ position: 1 })
})

test('a host abort interrupts a checkpoint blocked on sink evidence and runs scoped finalizers', async () => {
  const journal = createMemoryJournal()
  const inserting = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const allowInsertReturn = Promise.withResolvers<void>()
  const controller = new AbortController()
  let continued = false
  const stream = Sync.defineStream({
    id: 'cancel', destination, incremental,
    read: ({ emit, checkpoint }) => Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => closed.resolve()))
      yield* emit([{ id: 'a', raw: {} }])
      yield* checkpoint({ position: 1 })
      continued = true
    }),
  })
  const running = run([stream], { journal, signal: controller.signal, destination: { async insert() {
    inserting.resolve()
    await allowInsertReturn.promise
  } } })
  await inserting.promise
  controller.abort(new DOMException('host interrupt', 'AbortError'))
  await closed.promise
  allowInsertReturn.resolve()
  expect((await running).streams[0]).toMatchObject({ outcome: 'cancelled', checkpointVersion: 0 })
  expect(continued).toBe(false)
  expect((await journal.readCheckpoint(stream.id)).version).toBe(0)
  expect(journal.events.find((e) => e.eventKind === 'work_finished')).toMatchObject({ workState: 'cancelled', errorClass: 'cancelled' })
  expect(journal.events.map((event) => event.eventKind)).toContain('run_finished')
})

test('a reader rejects overlapping emissions', async () => {
  const stream = Sync.defineStream({
    id: 'overlap', destination, incremental,
    read: ({ checkpoint }) => Effect.all([
      checkpoint({ position: 1 }), checkpoint({ position: 2 }),
    ], { concurrency: 2, discard: true }),
  })
  expect((await run([stream])).streams[0]).toMatchObject({ outcome: 'failed', error: expect.stringContaining('Concurrent emissions') })
})

test('the provider quota pause does not delay a parameterized ClickHouse query', async () => {
  const definition = query({ returns: z.object({ id: z.string() }) })`SELECT ${p.string('id')} AS id`
  const stream = Sync.defineStream({
    id: 'query', destination,
    read: ({ emit }) => Effect.gen(function* () {
      yield* Sync.request('fixture.limited', {
        replay: 'never',
        classify: () => ({ error: 'limited', classification: { kind: 'rate_limited', retryAfterMs: 60_000 } }),
      }, async () => { throw new Error('provider quota') }).pipe(Effect.ignore)
      const rows = yield* Sync.query(definition, { id: 'a' }).pipe(Effect.provideService(Sync.QueryClient, {
        async query(input) {
          expect(input.query_params).toEqual({ id: 'a' })
          expect(input.abort_signal?.aborted).toBe(false)
          return { async text() { return '{"id":"a"}\n' } }
        },
      }))
      yield* emit(rows.map((row) => ({ id: row.id, raw: row })))
    }),
  })
  expect((await run([stream], { maxDurationMs: 1000 })).streams[0]).toMatchObject({ outcome: 'succeeded', rows: 1 })
})

test('an exhausted native reader keeps committed progress and interrupts its scope', async () => {
  const journal = createMemoryJournal()
  const closed = Promise.withResolvers<void>()
  const stream = Sync.defineStream({
    id: 'budget', destination, incremental, budget: { maxChunks: 1 },
    read: ({ emit }) => Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => closed.resolve()))
      yield* emit([{ id: 'a', raw: {} }], { state: { position: 1 } })
      yield* Effect.die('the next chunk must never be pulled')
    }),
  })
  expect((await run([stream], { journal })).streams[0]).toMatchObject({
    outcome: 'budget_exhausted', chunks: 1, rows: 1, checkpointVersion: 1,
  })
  await closed.promise
  expect((await journal.readCheckpoint(stream.id)).envelope?.state).toEqual({ position: 1 })
})

test('a native defect remains a per-stream failure with terminal evidence', async () => {
  const journal = createMemoryJournal()
  const failed = Sync.defineStream({ id: 'defect', destination, read: () => Effect.die(new Error('reader defect')) })
  const sibling = Sync.defineStream({ id: 'sibling', destination, read: ({ emit }) => emit([{ id: 'ok', raw: {} }]) })
  const result = await run([failed, sibling], { journal })
  expect(result.streams).toMatchObject([{ outcome: 'failed', error: 'reader defect' }, { outcome: 'succeeded', rows: 1 }])
  expect(journal.events.find((e) => e.namespaceId === failed.id && e.eventKind === 'work_finished'))
    .toMatchObject({ workState: 'failed', errorClass: 'unknown', detail: { error: 'reader defect' } })
})

test('the run deadline releases a native reader with a noncooperative SDK call and an idle generator with a hung finalizer', async () => {
  const journal = createMemoryJournal()
  const never = new Promise<never>(() => undefined)
  let requestSignal: AbortSignal | undefined
  let generatorClosing = false
  const sdk = Sync.defineStream({
    id: 'sdk-hangs', destination,
    read: () => Sync.request('sdk.read', {
      replay: 'never',
      classify: (cause) => ({ error: cause, classification: Sync.classifyFailure(cause) }),
    }, (signal) => {
      requestSignal = signal
      return never
    }),
  })
  const generator = defineStream({ id: 'generator-hangs', destination, budget: { maxChunks: 1 }, async *read() {
    try {
      yield { rows: [{ id: 'g', raw: {} }] }
    } finally {
      generatorClosing = true
      await never
    }
  } })
  const sibling = Sync.defineStream({ id: 'independent', destination, read: ({ emit }) => emit([{ id: 's', raw: {} }]) })
  const selected = selectStreams([
    definePipeline({ id: 'providers', streams: [sdk] }),
    definePipeline({ id: 'unrelated', streams: [generator, sibling] }),
  ], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: createMemoryDestination(), maxDurationMs: 500,
  })
  expect(result.streams).toMatchObject([
    { outcome: 'budget_exhausted', rows: 0 },
    { outcome: 'budget_exhausted', rows: 1 },
    { outcome: 'succeeded', rows: 1 },
  ])
  expect(requestSignal?.aborted).toBe(true)
  expect(generatorClosing).toBe(true)
  expect(journal.events.find((e) => e.namespaceId === sdk.id && e.eventKind === 'work_finished')?.workState).toBe('budget_exhausted')
  expect(journal.events.at(-1)?.eventKind).toBe('run_finished')
})

test('an array pipeline keeps ordinary scheduling options and runs both reader styles', async () => {
  const streams = [
    Sync.defineStream({ id: 'native', destination, read: ({ emit }) => emit([{ id: 'a', raw: {} }]) }),
    defineStream({ id: 'legacy', destination, async *read() { yield { rows: [{ id: 'b', raw: {} }] } } }),
  ]
  const input = { id: 'plain', streams, maxStreams: 1, tags: ['example'] }
  const pipeline = Sync.definePipeline(input)
  expect(pipeline).toEqual(definePipeline(input))
  const result = await runIngestion({
    selected: selectStreams([pipeline], ['example']), backfill: undefined,
  }, { destination: createMemoryDestination(), journal: createMemoryJournal() })
  expect(result.streams.map((stream) => stream.rows)).toEqual([1, 1])
})
