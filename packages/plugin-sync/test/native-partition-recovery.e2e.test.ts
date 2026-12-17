import { afterAll, beforeAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

import { createPrefix, createStatelessLiveExecutor, LOCAL_STACK_ENV, quoteIdent } from '@chkit/clickhouse/e2e-testkit'
import { table, toCreateSQL } from '@chkit/core'
import { Effect, Schema } from 'effect'
import { AbortError } from 'p-retry'

import { createClickHouseDestination, ingestionColumns } from '../src/destination.js'
import { Sync } from '../src/effect.js'
import { runIngestion, type ExecutionEnv, type ExecutionRequest } from '../src/executor.js'
import { createClickHouseJournal } from '../src/journal.js'
import { namespaceFor, namespaceForPartition } from '../src/partitions.js'
import { definePipeline, selectStreams } from '../src/registry.js'
import type { AnyStreamDefinition, DestinationAdapter, ExecutionResult, Journal, JournalEvent } from '../src/types.js'

const database = createPrefix('native_partition').slice(0, -1)
const writer = createStatelessLiveExecutor(LOCAL_STACK_ENV)
const clickhouse = createClickHouseDestination(writer)
const journal = createClickHouseJournal({ executor: writer, database, table: 'journal', targetId: 'test' })
const destination = table({
  database, name: 'messages',
  columns: [{ name: 'scenario', type: 'String' }, { name: 'mailbox', type: 'String' }, { name: 'id', type: 'String' }, ...ingestionColumns],
  engine: 'MergeTree()', orderBy: ['scenario', 'mailbox', 'id'],
  settings: { non_replicated_deduplication_window: '1000' },
})
const keys = ['support', 'billing'] as const
type Mailbox = typeof keys[number]
const history = {
  support: ['9007199254740993', '9007199254740998'],
  billing: ['9007199254741001', '9007199254741004'],
} satisfies Record<Mailbox, readonly string[]>
const mailboxCursor = Sync.cursorState({
  id: 'gmail.history', version: 1, schema: Schema.Struct({ historyId: Schema.String }),
})
const clock = () => new Date('2026-12-13T00:00:00.000Z')

beforeAll(async () => {
  await writer.command(`CREATE DATABASE ${quoteIdent(database)} ENGINE = Atomic`)
  await writer.command(toCreateSQL(destination))
}, 60_000)

afterAll(async () => {
  await writer.command(`DROP DATABASE IF EXISTS ${quoteIdent(database)} SYNC`)
  await writer.close()
}, 60_000)

test('journal fact lookup accepts literal namespace prefixes without a trailing colon', async () => {
  const id = 'mail.prefix'
  const result = await run(observeMailboxes(id).stream)
  expect(result.ok).toBe(true)
  const prefix = namespaceForPartition(id, 'support').slice(0, -1)
  expect(await journal.hasFacts!({ prefix })).toBe(true)
  expect(await journal.hasFacts!({ prefix: prefix + '%' })).toBe(false)
})

test('independent Gmail-style readers resume only pages lacking evidence after a sibling journal failure and lost reply', async () => {
  const id = 'gmail.partial'
  const support = namespaceForPartition(id, 'support')
  const billing = namespaceForPartition(id, 'billing')
  const billingWritten = Promise.withResolvers<void>()
  const supportRejected = Promise.withResolvers<void>()
  const releaseReply = Promise.withResolvers<void>()
  const billingAttempts: JournalEvent[] = []
  const tokens: Token[] = []
  const first = observeMailboxes(id)
  const lossyJournal: Journal = {
    ...journal,
    async append(events) {
      const batch = events.find((event) => event.eventKind === 'batch_committed')
      if (batch?.namespaceId === support && batch.checkpointVersion === 2) {
        supportRejected.resolve()
        throw new AbortError('support journal unavailable after its insert')
      }
      if (batch?.namespaceId === billing && batch.checkpointVersion === 1) {
        billingAttempts.push(batch)
        await journal.append(events)
        if (billingAttempts.length === 1) {
          billingWritten.resolve()
          await releaseReply.promise
          throw new Error('billing journal response lost after commit')
        }
        return
      }
      await journal.append(events)
    },
  }

  const initial = run(first.stream, { journal: lossyJournal, destination: recordTokens(tokens) })
  try {
    await Promise.all([billingWritten.promise, supportRejected.promise])
    expect(first.providerReads).toEqual(expect.arrayContaining([
      ['support', history.support[0]], ['support', history.support[1]], ['billing', history.billing[0]],
    ]))
    expect(first.providerReads).toHaveLength(3)
    expect(first.acknowledged).toEqual([['support', history.support[0]]])
    expect(await journal.readCheckpoint(support)).toMatchObject({ version: 1, envelope: { state: { historyId: history.support[0] } } })
    expect(await journal.readCheckpoint(billing)).toMatchObject({ version: 1, envelope: { state: { historyId: history.billing[0] } } })
  } finally {
    releaseReply.resolve()
  }

  const failed = await initial
  expect(failed.ok).toBe(false)
  expect(outcome(failed, 'support')).toMatchObject({
    namespaceId: support, outcome: 'failed', rows: 1, batches: 1, checkpointVersion: 1,
    error: 'support journal unavailable after its insert',
  })
  expect(outcome(failed, 'billing')).toMatchObject({
    namespaceId: billing, outcome: 'succeeded', rows: 2, batches: 2, checkpointVersion: 2,
  })
  expect(billingAttempts).toHaveLength(2)
  expect(billingAttempts[1]).toEqual(billingAttempts[0])
  expect(await physical(id)).toEqual(allMessages())
  expect(await receipts(failed.runId)).toEqual([
    { namespaceId: billing, version: 1, evidence: 'clickhouse_ack' },
    { namespaceId: billing, version: 2, evidence: 'clickhouse_ack' },
    { namespaceId: support, version: 1, evidence: 'clickhouse_ack' },
  ].sort(byNamespaceAndVersion))

  const replay = observeMailboxes(id, ['billing', 'support'])
  const resumed = await run(replay.stream, { destination: recordTokens(tokens) })
  expect(resumed.ok).toBe(true)
  expect(replay.opened.sort(byMailbox)).toEqual([
    ['billing', history.billing[1], history.billing[1]], ['support', history.support[0], history.support[0]],
  ])
  expect(replay.providerReads).toEqual([['support', history.support[1]]])
  expect(outcome(resumed, 'support')).toMatchObject({ namespaceId: support, rows: 1, batches: 1, checkpointVersion: 2 })
  expect(outcome(resumed, 'billing')).toMatchObject({ namespaceId: billing, rows: 0, batches: 0, checkpointVersion: 2 })
  expect(await receipts(resumed.runId)).toEqual([{ namespaceId: support, version: 2, evidence: 'clickhouse_ack' }])
  expect(await physical(id)).toEqual(allMessages())
  const replayed = tokens.filter(({ id }) => id === history.support[1])
  expect(replayed).toHaveLength(2)
  expect(replayed[0]?.token).toBe(replayed[1]?.token)
  expect(new Set(tokens.map(({ token }) => token)).size).toBe(4)
}, 30_000)

test('late journal evidence after cancellation advances only the mailbox that wrote it', async () => {
  const id = 'gmail.late'
  const support = namespaceForPartition(id, 'support')
  const billing = namespaceForPartition(id, 'billing')
  const billingWaiting = Promise.withResolvers<void>()
  const supportRejected = Promise.withResolvers<void>()
  const releaseWrite = Promise.withResolvers<void>()
  const billingWritten = Promise.withResolvers<void>()
  const controller = new AbortController()
  const tokens: Token[] = []
  const delayed: Journal = {
    ...journal,
    async append(events) {
      const batch = events.find((event) => event.eventKind === 'batch_committed')
      if (batch?.namespaceId === support) {
        supportRejected.resolve()
        throw new AbortError('support journal append failed')
      }
      if (batch?.namespaceId === billing) {
        billingWaiting.resolve()
        await releaseWrite.promise
        await journal.append(events)
        billingWritten.resolve()
        return
      }
      await journal.append(events)
    },
  }
  const first = observeMailboxes(id)
  const initial = run(first.stream, { signal: controller.signal, journal: delayed, destination: recordTokens(tokens) })
  let interrupted: ExecutionResult
  try {
    await Promise.all([supportRejected.promise, billingWaiting.promise])
    controller.abort()
    interrupted = await initial
    expect(interrupted.ok).toBe(false)
    expect(outcome(interrupted, 'billing')).toMatchObject({ outcome: 'cancelled', rows: 0, checkpointVersion: 0 })
    expect(first.acknowledged).toEqual([])
    expect(await receipts(interrupted.runId)).toEqual([])
    expect(await physical(id)).toEqual([
      { mailbox: 'billing', id: history.billing[0] }, { mailbox: 'support', id: history.support[0] },
    ])
  } finally {
    controller.abort()
    releaseWrite.resolve()
  }

  await billingWritten.promise
  expect(first.acknowledged).toEqual([])
  expect(await journal.readCheckpoint(support)).toMatchObject({ version: 0, envelope: undefined })
  expect(await journal.readCheckpoint(billing)).toMatchObject({ version: 1, envelope: { state: { historyId: history.billing[0] } } })
  expect(await receipts(interrupted.runId)).toEqual([{ namespaceId: billing, version: 1, evidence: 'clickhouse_ack' }])

  const replay = observeMailboxes(id)
  const resumed = await run(replay.stream, { destination: recordTokens(tokens) })
  expect(resumed.ok).toBe(true)
  expect(replay.opened.sort(byMailbox)).toEqual([
    ['billing', history.billing[0], history.billing[0]], ['support', undefined, undefined],
  ])
  expect(replay.providerReads.sort(byMailbox)).toEqual([
    ['billing', history.billing[1]], ['support', history.support[0]], ['support', history.support[1]],
  ])
  expect(outcome(resumed, 'support')).toMatchObject({ rows: 2, checkpointVersion: 2 })
  expect(outcome(resumed, 'billing')).toMatchObject({ rows: 1, checkpointVersion: 2 })
  expect(await physical(id)).toEqual(allMessages())
  const replayed = tokens.filter(({ id }) => id === history.support[0])
  expect(replayed).toHaveLength(2)
  expect(replayed[0]?.token).toBe(replayed[1]?.token)
}, 30_000)

test('a fresh runner reproduces the physical INSERT token after a partition worker is killed', async () => {
  const id = 'gmail.crash'
  const cutoff = clock().toISOString()
  const child = Bun.spawn(['node', fileURLToPath(new URL('./fixtures/native-partition-crash.mjs', import.meta.url))], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    env: { PATH: process.env.PATH, CHKIT_TEST_PORT: process.env.CHKIT_TEST_PORT },
  })
  child.stdin.write(JSON.stringify({
    database, id, cutoff, mailbox: 'support', historyId: history.support[0], destination,
  }))
  child.stdin.end()
  const [stderr, stdout] = await Promise.all([new Response(child.stderr).text(), new Response(child.stdout).text(), child.exited])
  expect(stderr).toBe('')
  expect(child.signalCode).toBe('SIGKILL')
  const crashed = JSON.parse(stdout)
  expect(crashed.token).toMatch(/^[a-f0-9]+:0-1$/)
  const support = namespaceForPartition(id, 'support')
  expect(await journal.readCheckpoint(support)).toMatchObject({ version: 0, envelope: undefined })
  expect(await physical(id)).toEqual([{ mailbox: 'support', id: history.support[0] }])

  const replay = observeMailboxes(id, ['billing', 'support'])
  const tokens: Token[] = []
  const resumed = await run(replay.stream, {
    now: () => new Date('2026-12-14T00:00:00.000Z'), destination: recordTokens(tokens),
  })
  expect(resumed.ok).toBe(true)
  expect(outcome(resumed, 'support')).toMatchObject({ namespaceId: support, rows: 2, checkpointVersion: 2 })
  expect(tokens.find(({ id }) => id === history.support[0])?.token).toBe(crashed.token)
  expect(tokens.find(({ id }) => id === history.billing[0])?.token).not.toBe(crashed.token)
  expect(await physical(id)).toEqual(allMessages())
}, 30_000)

test.each([
  ['emit', 'original', 1], ['emit', 'replacement', 1],
  ['commit', 'original', 1], ['commit', 'replacement', 2],
] as const)('%s after a lost INSERT reply with the %s interval at the same position', async (mode, replay, physicalRows) => {
  const id = `ambiguous.${mode}.${replay}`
  const tokens: string[] = []
  const acknowledged: string[] = []
  const stream = (interval: string) => Sync.definePartitionedStream({
    id, destination, incremental: mailboxCursor, partitions: { keys: ['support'], maxKeys: 1 },
    read: ({ emit, checkpoint, commit, partitionKey }) => Effect.gen(function* () {
      const rows = [{ scenario: id, mailbox: partitionKey, id: 'open' }]
      const state = { historyId: interval }
      if (mode === 'commit') yield* commit(rows, { id: interval, state })
      else {
        yield* emit(rows)
        yield* checkpoint(state)
      }
      acknowledged.push(interval)
    }),
  })
  const failed = await run(stream('original'), { destination: { async insert(input) {
    tokens.push(input.token)
    await clickhouse.insert(input)
    throw new AbortError('response lost after INSERT')
  } } })
  expect(outcome(failed, 'support')).toMatchObject({ outcome: 'failed', checkpointVersion: 0 })
  expect(acknowledged).toEqual([])
  expect(await physical(id)).toHaveLength(1)
  expect(await receipts(failed.runId)).toEqual([])

  const resumed = await run(stream(replay), { destination: { async insert(input) {
    tokens.push(input.token)
    await clickhouse.insert(input)
  } } })
  expect(outcome(resumed, 'support')).toMatchObject({ outcome: 'succeeded', checkpointVersion: 1 })
  expect(acknowledged).toEqual([replay])
  expect(tokens).toHaveLength(2)
  expect(new Set(tokens).size).toBe(physicalRows)
  expect(await physical(id)).toHaveLength(physicalRows)
}, 30_000)

test.each([
  ['insert', 'rev-1', 1], ['insert', 'rev-2', 2],
  ['journal', 'rev-1', 1], ['journal', 'rev-2', 2],
] as const)('switch from commit to named emit after lost %s reply, replaying %s', async (lost, replayId, copies) => {
  const id = `upgrade.${lost}.${replayId}`
  const namespace = namespaceForPartition(id, 'support')
  const previous = { historyId: 'before' }
  const tokens: Token[] = []
  const recorded = recordTokens(tokens)
  const accepted: string[] = []
  const stream = Sync.definePartitionedStream({
    id, destination, incremental: mailboxCursor, partitions: { keys: ['support'], maxKeys: 1 },
    read: ({ state, emit, checkpoint, commit, partitionKey }) => Effect.gen(function* () {
      const rows = [{ scenario: id, mailbox: partitionKey, id: 'open' }]
      if (!state) {
        yield* checkpoint(previous)
        yield* commit(rows, { id: 'rev-1', state: previous })
        accepted.push('old')
      } else {
        accepted.push(state.historyId)
        yield* emit(rows, { id: replayId })
        accepted.push('new')
        yield* checkpoint({ historyId: 'after' })
      }
    }),
  })
  const failed = await run(stream, {
    destination: { async insert(input) {
      await recorded.insert(input)
      if (lost === 'insert') throw new AbortError('lost INSERT reply')
    } },
    journal: { ...journal, async append(events) {
      await journal.append(events)
      if (lost === 'journal' && events.some((e) => e.sinkEvidence === 'clickhouse_ack')) throw new AbortError('lost journal reply')
    } },
  })
  expect(outcome(failed, 'support')).toMatchObject({ outcome: 'failed', checkpointVersion: 1 })
  expect(accepted).toEqual([])
  expect((await journal.readCheckpoint(namespace)).envelope?.state).toEqual(previous)
  expect(await physical(id)).toHaveLength(1)
  const resumed = await run(stream, { destination: recorded })
  expect(outcome(resumed, 'support')).toMatchObject({ outcome: 'succeeded', checkpointVersion: 2 })
  expect(accepted).toEqual(['before', 'new'])
  expect(tokens).toHaveLength(2)
  expect(new Set(tokens.map((t) => t.token)).size).toBe(copies)
  expect(await physical(id)).toHaveLength(copies)
  expect(await receipts(resumed.runId)).toEqual([
    { namespaceId: namespace, version: 1, evidence: 'clickhouse_ack' },
    { namespaceId: namespace, version: 2, evidence: 'none_required' },
  ])
}, 30_000)

test.each([
  ['constant', ['A']], ['payload', ['A', 'B']], ['revision', ['A', 'B', 'A']],
] as const)('A/B/A after two lost replies with a %s batch ID', async (identity, expected) => {
  const id = `revision.${identity}`
  const tokens: Token[] = []
  const recorded = recordTokens(tokens)
  for (const [index, mailbox] of ['A', 'B', 'A'].entries()) {
    const batchId = { constant: 'entity', payload: mailbox, revision: `rev-${index + 1}` }[identity]
    const stream = Sync.definePartitionedStream({
      id, destination, incremental: mailboxCursor, partitions: { keys: ['support'], maxKeys: 1 },
      read: ({ emit, checkpoint }) => Effect.gen(function* () {
        yield* emit([{ scenario: id, mailbox, id: 'entity' }], { id: batchId })
        yield* checkpoint({ historyId: 'done' })
      }),
    })
    const result = await run(stream, { destination: { async insert(input) {
      await recorded.insert(input)
      if (index < 2) throw new AbortError('lost INSERT reply')
    } } })
    expect((await physical(id)).map((r) => r.mailbox)).toEqual(expected.slice(0, index + 1).sort())
    if (index < 2) {
      expect(outcome(result, 'support')).toMatchObject({ outcome: 'failed', checkpointVersion: 0 })
      expect(await receipts(result.runId)).toEqual([])
    } else {
      expect(outcome(result, 'support')).toMatchObject({ outcome: 'succeeded', checkpointVersion: 1 })
    }
  }
  expect(tokens).toHaveLength(3)
  expect(new Set(tokens.map((t) => t.token)).size).toBe(expected.length)
}, 30_000)

test.each([
  ['emit', 'bare'], ['checkpoint', 'bare'], ['emit', 'named'], ['checkpoint', 'named'],
] as const)('restart after a lost %s journal reply with a %s emit', async (lost, mode) => {
  const id = `lost.${lost}.${mode}`
  const tokens: Token[] = []
  const resumedAt: Array<string | undefined> = []
  const acknowledged: string[] = []
  const stream = Sync.definePartitionedStream({
    id, destination, incremental: mailboxCursor, partitions: { keys: ['support'], maxKeys: 1 },
    read: ({ state, partitionKey, emit, checkpoint }) => Effect.gen(function* () {
      resumedAt.push(state?.historyId)
      if (!state) {
        const rows = [{ scenario: id, mailbox: partitionKey, id: 'first' }]
        if (mode === 'named') yield* emit(rows, { id: 'first' })
        else yield* emit(rows)
        acknowledged.push('emit')
        yield* checkpoint({ historyId: 'first' })
        acknowledged.push('checkpoint')
      }
    }),
  })
  const failed = await run(stream, {
    destination: recordTokens(tokens),
    journal: { ...journal, async append(events) {
      await journal.append(events)
      if (events.some((event) => event.eventKind === 'batch_committed' && event.checkpointVersion === (lost === 'emit' ? 0 : 1))) {
        throw new AbortError('response lost after journal insert')
      }
    } },
  })
  expect(outcome(failed, 'support')).toMatchObject({ outcome: 'failed', checkpointVersion: 0 })
  expect(acknowledged).toEqual(lost === 'emit' ? [] : ['emit'])
  const resumed = await run(stream, { destination: recordTokens(tokens) })
  expect(outcome(resumed, 'support')).toMatchObject({ outcome: 'succeeded', checkpointVersion: 1 })
  expect(resumedAt).toEqual([undefined, lost === 'emit' ? undefined : 'first'])
  expect(tokens).toHaveLength(lost === 'emit' ? 2 : 1)
  expect(new Set(tokens.map((t) => t.token)).size).toBe(1)
  expect(await physical(id)).toHaveLength(1)
}, 30_000)

test('compound sequential Gmail state stays usable and blocks reusing its stream ID for partitions', async () => {
  const id = 'gmail.sequential'
  const compound = Sync.cursorState({
    id: 'gmail.history', version: 1, schema: Schema.Struct({ support: Schema.String, billing: Schema.String }),
  })
  const state = { support: history.support[0], billing: history.billing[0] }
  const restored: unknown[] = []
  const sequential = Sync.defineStream({
    id, destination, incremental: compound,
    read: ({ checkpoint, state: previous }) => Effect.gen(function* () {
      restored.push(previous)
      if (previous === undefined) yield* checkpoint(state)
    }),
  })
  expect((await run(sequential)).ok).toBe(true)
  const original = await journal.readCheckpoint(id)
  expect(original).toMatchObject({ version: 1, envelope: { state } })

  const incompatible = observeMailboxes(id)
  const blocked = await run(incompatible.stream)
  expect(blocked.ok).toBe(false)
  expect(blocked.streams).toMatchObject([{
    streamId: id, namespaceId: id, outcome: 'failed', rows: 0, error: expect.stringContaining('unpartitioned journal history'),
  }])
  expect(incompatible.discoveries).toBe(0)
  expect(await runFactCount(blocked.runId)).toBe(0)
  expect(incompatible.opened).toEqual([])
  expect(await physical(id)).toEqual([])
  expect(await journal.readCheckpoint(namespaceForPartition(id, 'support'))).toMatchObject({ version: 0, envelope: undefined })
  expect(await journal.readCheckpoint(namespaceForPartition(id, 'billing'))).toMatchObject({ version: 0, envelope: undefined })

  const fresh = observeMailboxes('gmail.partitioned')
  expect((await run(fresh.stream)).ok).toBe(true)
  expect(fresh.opened.sort(byMailbox)).toEqual([['billing', undefined, undefined], ['support', undefined, undefined]])
  expect(await journal.readCheckpoint(id)).toEqual(original)
  expect((await run(sequential)).ok).toBe(true)
  expect(restored).toEqual([undefined, state])
}, 30_000)

test.each(['scheduled', 'backfill'] as const)('failed v0 legacy %s facts stop conversion before discovery', async (mode) => {
  const id = `gmail.legacy-v0.${mode}`
  const backfill = mode === 'backfill' ? { id: 'prior', from: undefined, to: undefined } : undefined
  const legacyNamespace = namespaceFor(id, backfill?.id)
  const legacy = Sync.defineStream({
    id, destination,
    read: ({ emit }) => emit([{ scenario: id, mailbox: 'support', id: history.support[0] }], { id: 'history:1' }),
  })
  const unavailable: Journal = {
    ...journal,
    async append(events) {
      if (events.some(({ eventKind }) => eventKind === 'batch_committed')) throw new AbortError('legacy journal unavailable')
      await journal.append(events)
    },
  }
  const failed = await run(legacy, { journal: unavailable }, { backfill })
  expect(failed.ok).toBe(false)
  expect(failed.streams).toMatchObject([{ namespaceId: legacyNamespace, outcome: 'failed', checkpointVersion: 0 }])
  expect(await journal.readCheckpoint(legacyNamespace)).toMatchObject({ version: 0, headSeq: 2, envelope: undefined })
  expect(await physical(id)).toEqual([{ mailbox: 'support', id: history.support[0] }])

  const partitioned = observeMailboxes(id)
  const rejected = await run(partitioned.stream)
  expect(rejected.ok).toBe(false)
  expect(rejected.streams).toMatchObject([{
    streamId: id, namespaceId: id, outcome: 'failed', rows: 0,
    error: expect.stringContaining('unpartitioned journal history'),
  }])
  expect(partitioned.discoveries).toBe(0)
  expect(await runFactCount(rejected.runId)).toBe(0)
  expect(await physical(id)).toEqual([{ mailbox: 'support', id: history.support[0] }])
}, 30_000)

test('three stateless partition commits acknowledge at v0 and block reverse conversion after a failed backfill', async () => {
  const id = 'gmail.partition-v0'
  const backfill = { id: 'prior', from: undefined, to: undefined }
  const namespaceId = namespaceForPartition(id, 'support', backfill)
  const committed: string[] = []
  const partitioned = Sync.definePartitionedStream({
    id, destination, partitions: { keys: ['support'], maxKeys: 1 },
    read: ({ partitionKey, commit }) => Effect.gen(function* () {
      for (const page of ['page-1', 'page-2', 'page-3']) {
        const rows = page === 'page-2' ? [] : [{ scenario: id, mailbox: partitionKey, id: page }]
        yield* commit(rows, { id: page, state: undefined })
        committed.push(page)
      }
      return yield* Effect.fail(new Error('provider failed after three acknowledged pages'))
    }),
  })
  const failed = await run(partitioned, {}, { backfill })
  expect(failed.ok).toBe(false)
  expect(outcome(failed, 'support')).toMatchObject({
    namespaceId, outcome: 'failed', rows: 2, batches: 3, checkpointVersion: 0,
    error: 'provider failed after three acknowledged pages',
  })
  expect(committed).toEqual(['page-1', 'page-2', 'page-3'])
  expect(await journal.readCheckpoint(namespaceId)).toMatchObject({ version: 0, envelope: undefined })
  const rows = ['page-1', 'page-3'].map((id) => ({ mailbox: 'support', id }))
  expect(await physical(id)).toEqual(rows)

  let opened = false
  const legacy = Sync.defineStream({ id, destination, read: () => Effect.sync(() => { opened = true }) })
  const rejected = await run(legacy)
  expect(rejected.ok).toBe(false)
  expect(rejected.streams).toMatchObject([{
    namespaceId: id, outcome: 'failed', error: expect.stringContaining('partitioned journal history'),
  }])
  expect(opened).toBe(false)
  expect(await runFactCount(rejected.runId)).toBe(0)
  expect(await physical(id)).toEqual(rows)
}, 30_000)

test('a partition backfill pins its explicit bounds, and an open bound stays null across execution cutoffs', async () => {
  const id = 'gmail.bounds'
  const backfill = { id: 'prior', from: new Date('2026-11-01T00:00:00Z'), to: undefined }
  const namespaceId = namespaceForPartition(id, 'support', backfill)
  const first = observeMailboxes(id, keys, 1)
  const partial = await run(first.stream, {}, { backfill, partitionKeys: ['support'] })
  expect(partial.streams).toHaveLength(1)
  expect(outcome(partial, 'support')).toMatchObject({ namespaceId, outcome: 'budget_exhausted', checkpointVersion: 1 })
  const facts = await writer.query<{ backfill: string }>(
    `SELECT JSONExtractRaw(detail_json, 'journal', 'backfill') AS backfill
     FROM ${quoteIdent(database)}.journal WHERE namespace_id = '${namespaceId}' AND event_seq = 1`,
  )
  expect(facts.map((fact) => JSON.parse(fact.backfill))).toEqual([
    { id: 'prior', from: '2026-11-01T00:00:00.000Z', to: null },
  ])

  const rejected = observeMailboxes(id)
  const mismatch = await run(rejected.stream, {}, {
    backfill: { ...backfill, to: new Date('2026-11-30T00:00:00Z') }, partitionKeys: ['support'],
  })
  expect(mismatch.ok).toBe(false)
  expect(outcome(mismatch, 'support')).toMatchObject({
    namespaceId, outcome: 'failed', error: expect.stringContaining('was already used with a different backfill range'),
  })
  expect(rejected.opened).toEqual([])
  expect(await runFactCount(mismatch.runId)).toBe(0)

  const otherKey = await run(rejected.stream, {}, {
    backfill: { ...backfill, to: new Date('2026-11-30T00:00:00Z') }, partitionKeys: ['billing'],
  })
  expect(outcome(otherKey, 'billing')).toMatchObject({
    outcome: 'failed', error: expect.stringContaining('was already used with a different backfill range'),
  })
  expect(await runFactCount(otherKey.runId)).toBe(0)
  expect(rejected.opened).toEqual([])
  expect(await physical(id)).toEqual([{ mailbox: 'support', id: history.support[0] }])

  const replay = observeMailboxes(id)
  const resumed = await run(replay.stream, { now: () => new Date('2026-12-21T11:00:00Z') }, {
    backfill: { ...backfill, from: new Date('2026-10-31T20:00:00-04:00') }, partitionKeys: ['support'],
  })
  expect(resumed.ok).toBe(true)
  expect(outcome(resumed, 'support')).toMatchObject({ namespaceId, rows: 1, checkpointVersion: 2 })
  expect(replay.providerReads).toEqual([['support', history.support[1]]])
  expect(await journal.readCheckpoint(namespaceForPartition(id, 'support'))).toMatchObject({ version: 0, headSeq: 0 })
  expect(await journal.readCheckpoint(namespaceForPartition(id, 'billing', backfill))).toMatchObject({ version: 0, headSeq: 0 })
}, 30_000)

test('each mailbox keeps its own committed checkpoint when its chunk budget is exhausted', async () => {
  const id = 'gmail.budget'
  const first = observeMailboxes(id, keys, 1)
  const partial = await run(first.stream)
  expect(partial.ok).toBe(false)
  expect(partial.streams).toHaveLength(2)
  for (const key of keys) {
    expect(outcome(partial, key)).toMatchObject({ outcome: 'budget_exhausted', rows: 1, batches: 1, checkpointVersion: 1 })
    expect(await journal.readCheckpoint(namespaceForPartition(id, key))).toMatchObject({
      version: 1, envelope: { state: { historyId: history[key][0] } },
    })
  }
  expect(first.providerReads.sort(byMailbox)).toEqual([
    ['billing', history.billing[0]], ['support', history.support[0]],
  ])

  const next = observeMailboxes(id)
  const resumed = await run(next.stream)
  expect(resumed.ok).toBe(true)
  expect(next.providerReads.sort(byMailbox)).toEqual([
    ['billing', history.billing[1]], ['support', history.support[1]],
  ])
  expect(await physical(id)).toEqual(allMessages())
}, 30_000)

test('a classified mailbox rate limit leaves another key free to commit through the shared request group', async () => {
  const id = 'gmail.cooldown'
  const providerError = new Error('provider throttle')
  const mappedError = new Error('support mailbox is rate limited')
  const classified = Promise.withResolvers<void>()
  const calls: Mailbox[] = []
  const stream = Sync.definePartitionedStream({
    id, destination,
    partitions: { keys, maxKeys: 2, requestGroup: 'gmail', cooldown: 'partition' },
    read: ({ partitionKey, commit }) => Effect.gen(function* () {
      if (partitionKey === 'billing') yield* Effect.promise(() => classified.promise)
      const rows = yield* Sync.request('gmail.history', {
        replay: 'never',
        classify(cause) {
          if (cause !== providerError) return { error: cause, classification: Sync.classifyFailure(cause) }
          classified.resolve()
          return { error: mappedError, classification: { kind: 'rate_limited', retryAfterMs: 60_000 } }
        },
      }, async () => {
        calls.push(partitionKey)
        if (partitionKey === 'support') throw providerError
        return [{ scenario: id, mailbox: partitionKey, id: history.billing[0] }]
      })
      yield* commit(rows, { id: 'history:1', state: undefined })
    }),
  })
  const pipeline = definePipeline({
    id: 'gmail', streams: [stream], maxStreams: 2, maxFetches: 2,
    requestLimits: { gmail: { maxConcurrent: 1, minIntervalMs: 10 } },
  })
  const result = await runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, {
    journal, destination: clickhouse, maxDurationMs: 5_000,
  })
  expect(result.ok).toBe(false)
  expect(outcome(result, 'support')).toMatchObject({ outcome: 'failed', rows: 0, error: mappedError.message })
  expect(outcome(result, 'billing')).toMatchObject({ outcome: 'succeeded', rows: 1 })
  expect(calls).toEqual(['support', 'billing'])
  expect(await physical(id)).toEqual([{ mailbox: 'billing', id: history.billing[0] }])
}, 15_000)

function observeMailboxes(id: string, order: readonly Mailbox[] = keys, maxChunks?: number) {
  const opened: Array<[Mailbox, string | undefined, string | undefined]> = []
  const providerReads: Array<[Mailbox, string]> = []
  const acknowledged: Array<[Mailbox, string]> = []
  let discoveries = 0
  const stream = Sync.definePartitionedStream({
    id, destination, incremental: mailboxCursor,
    partitions: {
      keys: () => { discoveries += 1; return order },
      maxKeys: 2,
    },
    ...(maxChunks === undefined ? {} : { budget: { maxChunks } }),
    read: ({ partitionKey, state, selection, commit }) => Effect.gen(function* () {
      opened.push([partitionKey, state?.historyId, selection?.historyId])
      const pages = history[partitionKey]
      const previous = state ? pages.indexOf(state.historyId) : -1
      if (state && previous === -1) return yield* Effect.fail(new Error('A mailbox received a foreign history cursor'))
      for (const [index, historyId] of pages.entries()) {
        if (index <= previous) continue
        const rows = yield* Sync.request('gmail.history', {
          replay: 'safe', classify: (error) => ({ error, classification: Sync.classifyFailure(error) }),
        }, async () => {
          providerReads.push([partitionKey, historyId])
          return [{ scenario: id, mailbox: partitionKey, id: historyId }]
        })
        yield* commit(rows, {
          id: `history:${index + 1}`, state: { historyId },
        })
        acknowledged.push([partitionKey, historyId])
      }
    }),
  })
  return { stream, opened, providerReads, acknowledged, get discoveries() { return discoveries } }
}

function run(
  stream: AnyStreamDefinition,
  options: Partial<ExecutionEnv> = {},
  request: Partial<Pick<ExecutionRequest, 'backfill' | 'partitionKeys'>> = {},
) {
  const selected = selectStreams([definePipeline({
    id: 'gmail', streams: [stream], maxStreams: 2, maxLoads: 2,
  })], [])
  return runIngestion({ selected, backfill: undefined, ...request }, { journal, destination: clickhouse, now: clock, maxDurationMs: 10_000, ...options })
}

function outcome(result: ExecutionResult, key: Mailbox) {
  const partition = result.streams.find((stream) => stream.partitionKey === key)
  if (!partition) throw new Error(`No result for mailbox ${key}`)
  return partition
}

interface Token { id: string; token: string }

function recordTokens(tokens: Token[]): DestinationAdapter {
  return {
    async insert(input) {
      for (const row of input.rows) tokens.push({ id: String(row.id), token: input.token })
      await clickhouse.insert(input)
    },
  }
}

function physical(id: string) {
  return writer.query<{ mailbox: string; id: string }>(
    `SELECT mailbox, id FROM ${quoteIdent(database)}.${quoteIdent(destination.name)} WHERE scenario = '${id}' ORDER BY mailbox, id`,
  )
}

function allMessages() {
  return Object.entries(history).sort(byMailbox).flatMap(([mailbox, ids]) => ids.map((id) => ({ mailbox, id })))
}

async function runFactCount(runId: string) {
  const counts = await writer.query<{ facts: number }>(
    `SELECT toUInt32(count()) AS facts FROM ${quoteIdent(database)}.journal WHERE run_id = '${runId}'`,
  )
  return counts[0]?.facts
}

function receipts(runId: string) {
  return writer.query<{ namespaceId: string; version: number; evidence: string }>(
    `SELECT DISTINCT namespace_id AS namespaceId, toUInt32(checkpoint_version) AS version, sink_evidence AS evidence
     FROM ${quoteIdent(database)}.journal WHERE run_id = '${runId}' AND event_kind = 'batch_committed' ORDER BY namespaceId, version`,
  )
}

function byMailbox(a: readonly [string, ...unknown[]], b: readonly [string, ...unknown[]]) {
  return a[0].localeCompare(b[0])
}

function byNamespaceAndVersion(a: { namespaceId: string; version: number }, b: { namespaceId: string; version: number }) {
  return a.namespaceId.localeCompare(b.namespaceId) || a.version - b.version
}
