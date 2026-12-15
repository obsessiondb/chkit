import { expect, test } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Effect, Schema } from 'effect'
import { AbortError } from 'p-retry'

import { Sync, type PublicationError } from './effect.js'
import { runIngestion, type ExecutionEnv, type ExecutionRequest } from './executor.js'
import { namespaceForPartition } from './partitions.js'
import { definePipeline, selectStreams } from './registry.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'
import type { AnyStreamDefinition } from './types.js'

const destination = rawTable({ database: 'test', name: 'events' })
const incremental = Sync.cursorState({ id: 'cursor', version: 1, schema: Schema.Number })
const spec = { id: 'events', destination, incremental, partitions: { keys: ['one'], maxKeys: 1 }, batchSize: 100 }
const row = { id: 'same', raw: {} }
const url = 'https://fixture.invalid/events'

function fixture() {
  const journal = createMemoryJournal()
  const sink = createMemoryDestination()
  const run = (stream: AnyStreamDefinition, env: Partial<ExecutionEnv> = {}, backfill?: ExecutionRequest['backfill']) => {
    const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
    return runIngestion({ selected, backfill }, {
      journal, destination: sink, retry: { retries: 0 }, fetch: async () => new Response('ok'), ...env,
    })
  }
  return { journal, sink, run, batches: () => journal.events.filter((event) => event.eventKind === 'batch_committed') }
}

test('each partition publication waits for the sink and journal and carries the latest snapshot', async () => {
  const { journal, sink, run, batches } = fixture()
  const trace: string[] = []
  const source = { id: 'a', raw: { n: 1 } }
  const next = { cursor: 2 }
  const stream = Sync.definePartitionedStream({
    ...spec, incremental: Sync.cursorState({ id: 'object', version: 1, schema: Schema.Struct({ cursor: Schema.Number }) }),
    read: ({ emit, checkpoint, commit }) => Effect.gen(function* () {
      yield* emit([source])
      trace.push('emitted')
      yield* checkpoint(next)
      trace.push('saved')
      yield* emit([row])
      yield* checkpoint({ cursor: 2 })
      yield* commit([row], { id: 'third', state: { cursor: 3 } })
      yield* emit([row])
    }),
  })
  const result = await run(stream, {
    destination: { async insert(input) {
      source.raw.n = 99
      await sink.insert(input)
      trace.push('sink')
    } },
    journal: { ...journal, async append(events) {
      if (events.some((e) => e.checkpointVersion === 1)) next.cursor = 99
      await journal.append(events)
      if (events.some((e) => e.eventKind === 'batch_committed')) trace.push('journal')
    } },
  })
  expect(result.streams[0]).toMatchObject({ outcome: 'succeeded', rows: 4, batches: 6, chunks: 4, checkpointVersion: 2 })
  expect(trace.slice(0, 5)).toEqual(['sink', 'journal', 'emitted', 'journal', 'saved'])
  expect(sink.tables.get('test.events')?.[0]?.raw).toEqual({ n: 1 })
  expect(batches().map((b) => [b.checkpointVersion, b.checkpoint?.state, b.sinkEvidence])).toEqual([
    [0, undefined, 'clickhouse_ack'], [1, { cursor: 2 }, 'none_required'], [1, { cursor: 2 }, 'clickhouse_ack'],
    [1, { cursor: 2 }, 'none_required'], [2, { cursor: 3 }, 'clickhouse_ack'], [2, { cursor: 3 }, 'clickhouse_ack'],
  ])
})

test.each(['too_many_rows', 'invalid_rows', 'invalid_options', 'invalid_state', 'invalid_id'] as const)(
  'caught %s fences split and mixed publications through reader exit', async (reason) => {
    const { run, batches } = fixture()
    const seen: PublicationError[] = []
    const record = (error: PublicationError) => Effect.sync(() => { seen.push(error) })
    const stream = Sync.definePartitionedStream({
      ...spec, budget: { maxChunkRows: 1 },
      read: ({ emit, checkpoint, commit }) => Effect.gen(function* () {
        const rejected = {
          too_many_rows: emit([row, row]),
          invalid_rows: emit([{ id: 'x', raw: { bad: () => 1 } }]),
          // @ts-expect-error exercise the JavaScript call too
          invalid_options: emit([row], { state: 1 }),
          invalid_state: checkpoint('invalid' as never),
          invalid_id: commit([row], { id: '', state: 1 }),
        }
        yield* rejected[reason].pipe(Effect.catchTag('PublicationError', record))
        yield* checkpoint(2).pipe(Effect.catch(record))
        yield* emit([row]).pipe(Effect.catch(record))
        yield* commit([], { id: 'skip', state: 3 }).pipe(Effect.catch(record))
      }),
    })
    expect((await run(stream)).streams[0]).toMatchObject({ outcome: 'failed', checkpointVersion: 0, rows: 0 })
    expect(seen.map((e) => e.reason)).toEqual([reason, reason, reason, reason])
    expect(batches()).toEqual([])
  },
)

test('a concurrent rejected emit poisons the attempt even after the first write drains', async () => {
  const { run, batches } = fixture()
  const errors: string[] = []
  const stream = Sync.definePartitionedStream({
    ...spec,
    read: ({ emit, commit }) => Effect.gen(function* () {
      yield* Effect.all([row, row].map((r) => emit([r]).pipe(Effect.catch((e) => Effect.sync(() => {
        errors.push(e.reason)
      })))), { concurrency: 2 })
      yield* commit([], { id: 'skip', state: 1 })
    }),
  })
  expect((await run(stream)).streams[0]).toMatchObject({ outcome: 'failed', checkpointVersion: 0 })
  expect(errors).toEqual(['concurrent'])
  expect(batches().every((b) => b.checkpoint === undefined)).toBe(true)
})

test.each(['checkpoint', 'commit'] as const)('a queued %s cannot advance after a concurrent emit rejection', async (kind) => {
  const { run, batches } = fixture()
  const errors: string[] = []
  const stream = Sync.definePartitionedStream({
    ...spec,
    read: ({ emit, checkpoint, commit }) => Effect.all([
      kind === 'checkpoint' ? checkpoint(1) : commit([row], { id: 'first', state: 1 }),
      emit([row]).pipe(Effect.catch((e) => Effect.sync(() => { errors.push(e.reason) }))),
    ], { concurrency: 2, discard: true }),
  })
  expect((await run(stream)).streams[0]).toMatchObject({ outcome: 'failed', checkpointVersion: 0 })
  expect(errors).toEqual(['concurrent'])
  expect(batches()).toEqual([])
})

test.each(['checkpoint', 'empty', 'rows'] as const)('one chunk advances one %s page per run', async (kind) => {
  const { run, sink, batches } = fixture()
  const fetched: number[] = []
  const stream = Sync.definePartitionedStream({
    ...spec, budget: { maxChunks: 1 },
    read: ({ state, emit, checkpoint }) => Effect.gen(function* () {
      for (let n = (state ?? 0) + 1; n <= 4; n++) {
        yield* Sync.request('events.list', { replay: 'never' }, async () => { fetched.push(n) })
        if (kind !== 'checkpoint') yield* emit(kind === 'empty' ? [] : [row])
        yield* checkpoint(n)
      }
    }),
  })
  for (const version of [1, 2, 3]) {
    expect((await run(stream)).streams[0]).toMatchObject({ outcome: 'budget_exhausted', chunks: 1, checkpointVersion: version })
  }
  expect(fetched).toEqual([1, 2, 3])
  expect(sink.tokens).toHaveLength(kind === 'rows' ? 3 : 0)
  expect(batches()).toHaveLength(kind === 'checkpoint' ? 3 : 6)
})

test.each(['request', 'fetch', 'requestEffect', 'commit', 'emit', 'empty'] as const)(
  'a denied %s after the last emit cannot be caught to advance or succeed', async (kind) => {
    const { run, sink, batches } = fixture()
    let calls = 0
    const stream = Sync.definePartitionedStream({
      ...spec, budget: { maxChunks: 1 },
      read: ({ emit, checkpoint, commit }) => Effect.gen(function* () {
        yield* emit(kind === 'empty' ? [] : [row])
        const blocked = {
          request: Sync.request('events.send', { replay: 'never' }, async () => { calls++ }),
          fetch: Sync.fetch(url, undefined, { replay: 'never' }).pipe(Effect.asVoid),
          requestEffect: Sync.requestEffect('events.send', { replay: 'never' }, Effect.sync(() => { calls++ })),
          commit: commit([row], { id: 'extra', state: 1 }),
          emit: emit([row]),
          empty: emit([]),
        }
        yield* blocked[kind].pipe(Effect.catchCause(() => Effect.void))
        yield* checkpoint(2)
      }),
    })
    const result = await run(stream, { fetch: async () => { calls++; return new Response('extra') } })
    expect(result.streams[0]).toMatchObject({ outcome: 'budget_exhausted', chunks: 1, checkpointVersion: 0 })
    expect(calls).toBe(0)
    expect(sink.tokens).toHaveLength(kind === 'empty' ? 0 : 1)
    expect(batches()).toHaveLength(1)
  },
)

test.each(['stable', 'changed', 'reordered', 'regrouped'] as const)('replay after a confirmed prefix with %s rows', async (kind) => {
  const { run, sink, batches } = fixture()
  const a = { id: 'a', raw: {} }
  const b = { id: 'b', raw: {} }
  const stream = Sync.definePartitionedStream({
    ...spec,
    read: ({ state, emit, checkpoint }) => Effect.gen(function* () {
      if (state === undefined) {
        yield* emit([row])
        yield* checkpoint(1)
        yield* emit([a, b])
        yield* Sync.fetch(url, undefined, { replay: 'never' })
      } else {
        const replay = { stable: [[a, b]], changed: [[a, row]], reordered: [[b, a]], regrouped: [[a], [b]] }
        for (const rows of replay[kind]) yield* emit(rows)
      }
      yield* checkpoint(2)
    }),
  })
  const failed = await run(stream, { fetch: async () => new Response('', { status: 503 }) })
  expect(failed.streams[0]).toMatchObject({ outcome: 'failed', rows: 3, checkpointVersion: 1 })
  expect(batches().at(-1)?.checkpoint?.state).toBe(1)
  expect((await run(stream)).streams[0]).toMatchObject({ outcome: 'succeeded', rows: 2, checkpointVersion: 2 })
  expect(batches()[2]?.batchId === batches()[3]?.batchId).toBe(kind === 'stable')
  expect(sink.tables.get('test.events')).toHaveLength(kind === 'stable' ? 3 : 5)
})

test('identical emits have separate positions, sibling and backfill identities', async () => {
  const { run, sink, batches } = fixture()
  const stream = Sync.definePartitionedStream({
    ...spec, partitions: { keys: ['one', 'two'], maxKeys: 2 },
    read: ({ emit, checkpoint }) => Effect.gen(function* () {
      yield* emit([row])
      yield* emit([row])
      yield* checkpoint(1)
    }),
  })
  expect((await run(stream)).ok).toBe(true)
  expect((await run(stream, {}, { id: 'old', from: undefined, to: undefined })).ok).toBe(true)
  expect(new Set(batches().map((e) => e.namespaceId)).size).toBe(4)
  expect(sink.tokens).toHaveLength(8)
})

test.each(['cancel', 'journal'] as const)('a terminal %s during an emit stops the reader before its checkpoint', async (fault) => {
  const { journal, sink, run, batches } = fixture()
  const host = new AbortController()
  const trace: string[] = []
  const stream = Sync.definePartitionedStream({
    ...spec, budget: { maxChunks: 1 },
    read: ({ emit, checkpoint }) => Effect.gen(function* () {
      yield* emit([row]).pipe(Effect.catch(() => Effect.sync(() => { trace.push('caught') })))
      trace.push('continued')
      yield* checkpoint(1)
    }),
  })
  const result = await run(stream, {
    signal: host.signal,
    destination: { async insert(input) {
      await sink.insert(input)
      if (fault === 'cancel') host.abort()
    } },
    journal: { ...journal, async append(events) {
      if (events.some((event) => event.eventKind === 'batch_committed')) throw new AbortError('journal unavailable')
      await journal.append(events)
    } },
  })
  expect(result.streams[0]).toMatchObject({ outcome: fault === 'cancel' ? 'cancelled' : 'failed', checkpointVersion: 0 })
  expect(trace).toEqual([])
  expect(sink.tokens).toHaveLength(1)
  expect(batches()).toEqual([])
  expect((await journal.readCheckpoint(namespaceForPartition(spec.id, 'one'))).version).toBe(0)
  expect((await run(stream)).streams[0]?.checkpointVersion).toBe(1)
  expect(sink.tokens).toHaveLength(1)
})
