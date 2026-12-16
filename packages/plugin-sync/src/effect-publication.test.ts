import { expect, test } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Effect, Schema } from 'effect'

import { Sync, type PublicationError } from './effect.js'
import { runIngestion, type ExecutionEnv } from './executor.js'
import { definePipeline, selectStreams } from './registry.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'
import type { AnyStreamDefinition } from './types.js'

const destination = rawTable({ database: 'test', name: 'publication' })
const incremental = Sync.cursorState({ id: 'fixture', version: 1, schema: Schema.Number })
const row = { id: 'one', raw: {} }
const partitions = { keys: ['first'], maxKeys: 1 }

function run(stream: AnyStreamDefinition, env: Partial<ExecutionEnv> = {}) {
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  return runIngestion({ selected, backfill: undefined }, {
    journal: createMemoryJournal(), destination: createMemoryDestination(), retry: { retries: 0 }, ...env,
  })
}

test('only local publication failures can be corrected before submission', async () => {
  const errors: PublicationError[] = []
  const capture = (error: PublicationError) => Effect.sync(() => { errors.push(error) })
  const stream = Sync.defineStream({
    id: 'local', destination, incremental, budget: { maxChunkRows: 1 },
    read: ({ emit, checkpoint }) => Effect.gen(function* () {
      yield* emit([row], { id: '' }).pipe(Effect.catchTag('PublicationError', capture))
      yield* emit([row, row]).pipe(Effect.catch(capture))
      yield* emit([{ id: 'two', raw: { get secret() { throw new Error('private') } } }]).pipe(Effect.catch(capture))
      yield* checkpoint('private' as never).pipe(Effect.catch(capture))
      yield* emit([row])
      yield* Effect.all([checkpoint(1), checkpoint(2)].map((task) => task.pipe(Effect.catch(capture))), { concurrency: 2 })
    }),
  })
  const journal = createMemoryJournal()
  const result = await run(stream, { journal })
  expect(result.streams[0]).toMatchObject({ outcome: 'succeeded', rows: 1, chunks: 2, checkpointVersion: 1 })
  expect(errors.map(({ operation, reason }) => [operation, reason])).toEqual([
    ['emit', 'invalid_id'], ['emit', 'too_many_rows'], ['emit', 'invalid_rows'],
    ['checkpoint', 'invalid_state'], ['checkpoint', 'concurrent'],
  ])
  expect(errors.every((error) => error.cause === undefined)).toBe(true)
  expect(JSON.stringify({ errors, events: journal.events })).not.toContain('private')
})

test('invalid commits enqueue nothing and a valid replacement waits for durable evidence', async () => {
  const reasons: string[] = []
  const journal = createMemoryJournal()
  const stream = Sync.definePartitionedStream({
    id: 'partitioned', destination, incremental, partitions,
    read: ({ commit }) => Effect.gen(function* () {
      for (const options of [{ id: '', state: 1 }, { id: 'first', state: 'private' as never }]) {
        yield* commit([row], options).pipe(Effect.catch((error) => Effect.sync(() => { reasons.push(error.reason) })))
      }
      yield* commit([row], { id: 'first', state: 1 })
      reasons.push(journal.events.at(-1)?.eventKind ?? '')
    }),
  })
  expect((await run(stream, { journal })).streams[0]).toMatchObject({ outcome: 'succeeded', chunks: 1, rows: 1, checkpointVersion: 1 })
  expect(reasons).toEqual(['invalid_id', 'invalid_state', 'batch_committed'])
})

test.each(['sink', 'journal'] as const)('a %s failure interrupts commit even with a recovery handler', async (where) => {
  const journal = createMemoryJournal()
  const append = journal.append.bind(journal)
  journal.append = async (events) => {
    if (where === 'journal' && events.some((event) => event.eventKind === 'batch_committed')) throw new Error('journal failure')
    await append(events)
  }
  const calls: string[] = []
  const stream = Sync.definePartitionedStream({
    id: 'blocked', destination, incremental, partitions,
    read: ({ commit }) => Effect.gen(function* () {
      yield* Sync.request('fixture.read', { replay: 'safe' }, async () => { calls.push('read') })
      yield* commit([row], { id: 'first', state: 1 }).pipe(Effect.catch(() => Effect.sync(() => { calls.push('caught') })))
      calls.push('continued')
    }),
  })
  const result = await run(stream, { journal, destination: { async insert() {
    calls.push('insert')
    if (where === 'sink') throw new Error('sink failure')
  } } })
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', error: `${where} failure`, checkpointVersion: 0 })
  expect(calls).toEqual(where === 'sink' ? ['read', 'insert', 'insert', 'insert'] : ['read', 'insert'])
})

test('an attempt cannot publish rows even if the provider policy retries every typed error', async () => {
  let calls = 0
  const stream = Sync.defineStream({
    id: 'invalid', destination,
    read: ({ emit }) => Sync.requestEffect('items.list', { replay: 'safe', classify: () => ({ kind: 'transient' }) },
      Effect.suspend(() => { calls++; return emit([row]) })),
  })
  const result = await run(stream, { retry: { retries: 1, minTimeout: 1 } })
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', rows: 0, chunks: 0 })
  expect(calls).toBe(1)
})
