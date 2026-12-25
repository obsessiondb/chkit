import { afterAll, beforeAll, expect, test } from 'bun:test'

import { createPrefix, createStatelessLiveExecutor, LOCAL_STACK_ENV, quoteIdent } from '@chkit/clickhouse/e2e-testkit'
import { rawTable, table, toCreateSQL } from '@chkit/core'
import { Effect, Schema } from 'effect'

import { createClickHouseDestination } from './destination.js'
import { Sync } from './effect.js'
import { runIngestion } from './executor.js'
import { cursorState } from './incremental.js'
import { createClickHouseJournal } from './journal.js'
import { definePipeline, defineStream, selectStreams } from './registry.js'
import type { AnyStreamDefinition, DestinationAdapter, Journal } from './types.js'

const prefix = createPrefix('native_sync')
const database = prefix.slice(0, -1)
const writer = createStatelessLiveExecutor(LOCAL_STACK_ENV)
const target = table({ ...rawTable({ database, name: 'rows' }), settings: { non_replicated_deduplication_window: '100' } })
const qualified = `${quoteIdent(database)}.${quoteIdent(target.name)}`
const checkpointIdentity = { id: 'test.position', version: 1 }
const nativeCursor = Sync.cursorState({ ...checkpointIdentity, schema: Schema.NumberFromString })
const plainCursor = cursorState({ ...checkpointIdentity, parse: (raw) => String(raw) })
const clock = () => new Date('2026-10-01T00:00:00.000Z')

beforeAll(async () => {
  await writer.command(`CREATE DATABASE ${quoteIdent(database)} ENGINE = Atomic`)
  await writer.command(toCreateSQL(target))
}, 60_000)

afterAll(async () => {
  await writer.command(`DROP DATABASE IF EXISTS ${quoteIdent(database)} SYNC`)
  await writer.close()
}, 60_000)

test.each(['native', 'generator'] as const)('%s crash replayed by the other reader preserves real ClickHouse write tokens', async (first) => {
  const id = `replay.${first}`
  const streamInput = { id, destination: target, batchSize: 2 }
  const row = (position: number) => ({ id: `${first}-${position}`, raw: { position } })
  const native = Sync.defineStream({
    ...streamInput, incremental: nativeCursor,
    read: ({ emit, state }) => Effect.gen(function* () {
      if (state === undefined) {
        yield* emit([row(1)])
        yield* emit([row(2)], { state: 2 })
      }
      yield* emit([row(3)], { id: 'third', state: 3 })
      yield* emit([], { state: 4 })
    }),
  })
  const generator = defineStream({
    ...streamInput, incremental: plainCursor,
    async *read({ state }) {
      if (state === undefined) {
        yield { rows: [row(1)] }
        yield { rows: [row(2)], state: '2' }
      }
      yield { rows: [row(3)], id: 'third', state: '3' }
      yield { rows: [], state: '4' }
    },
  })
  const journal = createClickHouseJournal({ executor: writer, database, table: 'journal', targetId: id })
  const conflictingTokens: string[] = []
  const clickhouse = createClickHouseDestination(writer)
  const destination: DestinationAdapter = {
    async insert(input) {
      if (input.rows.some((item) => item.id === row(3).id)) conflictingTokens.push(input.token)
      await clickhouse.insert(input)
    },
  }
  const blocked: Journal = {
    ...journal,
    async append(events) {
      if (events.some((event) => event.eventKind === 'batch_committed' && event.checkpoint?.state === '3')) {
        throw new Error('journal unavailable after insert')
      }
      await journal.append(events)
    },
  }
  const run = (stream: AnyStreamDefinition, targetJournal: Journal) => runIngestion({
    selected: selectStreams([definePipeline({ id: 'test', streams: [stream] })], []), backfill: undefined,
  }, { journal: targetJournal, destination, now: clock })
  const failed = await run(first === 'native' ? native : generator, blocked)
  expect(failed.streams[0]).toMatchObject({ outcome: 'failed', rows: 2, checkpointVersion: 1 })
  expect((await journal.readCheckpoint(id)).envelope).toEqual({ strategy: 'test.position', version: 1, state: '2' })

  const resumed = await run(first === 'native' ? generator : native, journal)
  expect(resumed.streams[0]).toMatchObject({ outcome: 'succeeded', rows: 1, batches: 2, checkpointVersion: 3 })
  expect(conflictingTokens).toHaveLength(2)
  expect(conflictingTokens[0]).toBe(conflictingTokens[1])
  expect((await journal.readCheckpoint(id)).envelope?.state).toBe('4')
  const physicalRows = await writer.query<{ id: string }>(`SELECT id FROM ${qualified} WHERE startsWith(id, '${first}-') ORDER BY id`)
  expect(physicalRows).toEqual([1, 2, 3].map((position) => ({ id: row(position).id })))
}, 30_000)

test('a lost checkpoint response keeps the native barrier closed until an exact journal retry', async () => {
  const id = 'barrier.ack'
  const journal = createClickHouseJournal({ executor: writer, database, table: 'journal', targetId: id })
  const appendAttempts: string[] = []
  let resumed = false
  const lossy: Journal = {
    ...journal,
    async append(events) {
      await journal.append(events)
      const commit = events.find((event) => event.eventKind === 'batch_committed')
      if (!commit) return
      expect(resumed).toBe(false)
      appendAttempts.push(JSON.stringify(commit))
      if (appendAttempts.length === 1) throw new Error('lost checkpoint acknowledgement')
    },
  }
  const stream = Sync.defineStream({
    id, destination: target, incremental: nativeCursor,
    read: ({ emit, checkpoint }) => Effect.gen(function* () {
      yield* emit([{ id, raw: { position: 1 } }])
      yield* checkpoint(1)
      resumed = true
    }),
  })
  const result = await runIngestion({
    selected: selectStreams([definePipeline({ id: 'test', streams: [stream] })], []), backfill: undefined,
  }, { journal: lossy, destination: createClickHouseDestination(writer), now: clock })
  expect(result.streams[0]).toMatchObject({ outcome: 'succeeded', rows: 1, batches: 1, checkpointVersion: 1 })
  expect(appendAttempts).toHaveLength(2)
  expect(appendAttempts[0]).toEqual(appendAttempts[1])
  expect(resumed).toBe(true)
  expect((await journal.readCheckpoint(id)).envelope?.state).toBe('1')
}, 30_000)

test('a permanently unavailable checkpoint append fails without resuming the reader', async () => {
  const id = 'barrier.unavailable'
  const journal = createClickHouseJournal({ executor: writer, database, table: 'journal', targetId: id })
  let resumed = false
  const unavailable: Journal = {
    ...journal,
    async append(events) {
      if (events.some((event) => event.eventKind === 'batch_committed')) throw new Error('checkpoint append unavailable')
      await journal.append(events)
    },
  }
  const stream = Sync.defineStream({
    id, destination: target, incremental: nativeCursor,
    read: ({ emit, checkpoint }) => Effect.gen(function* () {
      yield* emit([{ id, raw: {} }])
      yield* checkpoint(1)
      resumed = true
    }),
  })
  const result = await runIngestion({
    selected: selectStreams([definePipeline({ id: 'test', streams: [stream] })], []), backfill: undefined,
  }, { journal: unavailable, destination: createClickHouseDestination(writer), now: clock })
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', checkpointVersion: 0, error: 'checkpoint append unavailable' })
  expect(await writer.query(`SELECT id FROM ${qualified} WHERE id = '${id}'`)).toEqual([{ id }])
  expect(resumed).toBe(false)
  expect((await journal.readCheckpoint(id)).version).toBe(0)
}, 30_000)
