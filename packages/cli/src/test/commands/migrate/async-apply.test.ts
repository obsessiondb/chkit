import { afterEach, describe, expect, test } from 'bun:test'

import { type ClickHouseExecutor, type ClickHouseSettings, type QueryStatus, type QueryStatusOptions, SubmitNotSentError } from '@chkit/clickhouse'

import {
  applyAsyncStatement,
  ATTEMPT_RECORD_MARKER,
  makeDeterministicQueryId,
  PREPARED_RECORD_MARKER,
} from '../../../commands/migrate/async-apply.js'
import { abandonMigrationState } from '../../../commands/migrate/abandon.js'
import {
  createJournalStore,
  type JournalStore,
  type MigrationRowState,
  operationAsStored,
  type OperationState,
} from '../../../runtime/journal-store.js'

type StatusCall = { queryId: string; afterTime?: string; everyReplica?: boolean; runningOnly?: boolean }
type SubmitCall = { sql: string; queryId?: string; settings?: ClickHouseSettings }
type CommandCall = { sql: string; settings?: ClickHouseSettings }

interface FakeExecutor {
  db: ClickHouseExecutor
  sleep: (ms: number) => Promise<void>
  statusCalls: StatusCall[]
  submitCalls: SubmitCall[]
  commandCalls: CommandCall[]
  events: string[]
}

// Differs from the client clock (FIXED_NOW) on purpose: the query_log bound must come from the server.
const SERVER_NOW_MS = 1_700_000_100_000
const SERVER_DATABASE = 'analytics'
const RUNNING_ELAPSED_MS = 30_000
// An hour before SERVER_NOW_MS.
const RETRY_BOUND = '2023-11-14T21:15:00.000Z'
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function createFakeExecutor(
  statuses: Array<QueryStatus | Error>,
  // deferSubmit settles the submit only after the polls of a no-sleep test ran.
  options: { failSubmit?: () => Error; deferSubmit?: boolean; clock?: { ms: number } } = {},
): FakeExecutor {
  const statusCalls: StatusCall[] = []
  const submitCalls: SubmitCall[] = []
  const commandCalls: CommandCall[] = []
  const events: string[] = []
  const queue = [...statuses]
  const clock = options.clock ?? { ms: SERVER_NOW_MS }
  const sleep = async (ms: number) => {
    clock.ms += ms
  }
  const db = {
    async query(sql: string) {
      events.push(`query: ${sql}`)
      return [{ now_ms: String(clock.ms), database: SERVER_DATABASE }]
    },
    async submit(sql: string, queryId?: string, settings?: ClickHouseSettings) {
      events.push('submit')
      submitCalls.push({ sql, queryId, ...(settings ? { settings } : {}) })
      if (options.deferSubmit) await new Promise((resolve) => setTimeout(resolve, 10))
      if (options.failSubmit) throw options.failSubmit()
      return queryId ?? 'fallback-id'
    },
    async queryStatus(queryId: string, opts?: QueryStatusOptions) {
      events.push('status')
      statusCalls.push({
        queryId,
        afterTime: opts?.afterTime,
        everyReplica: opts?.everyReplica,
        ...(opts?.runningOnly ? { runningOnly: true } : {}),
      })
      const next = queue.shift()
      if (!next) {
        throw new Error('queryStatus called more times than fake has answers for')
      }
      if (next instanceof Error) throw next
      // A read of system.processes alone never finds a query that ended.
      if (opts?.runningOnly && next.status !== 'running') return { status: 'unknown' }
      return next
    },
    async command(sql: string, settings?: ClickHouseSettings) {
      commandCalls.push({ sql, ...(settings ? { settings } : {}) })
    },
  } as unknown as ClickHouseExecutor
  return { db, sleep, statusCalls, submitCalls, commandCalls, events }
}

interface FakeStore {
  store: JournalStore
  writes: MigrationRowState[]
}

// fingerprints: false is a journal without the operation_fingerprints column. everyCopy: false is a read that cannot cover every copy.
function createFakeJournalStore(initial: MigrationRowState | null = null, options: { fingerprints?: boolean; everyCopy?: boolean } = {}): FakeStore {
  let current: MigrationRowState | null = initial
  const writes: MigrationRowState[] = []
  const fingerprints = options.fingerprints ?? true
  const everyCopy = options.everyCopy ?? true
  const store: JournalStore = {
    databaseMissing: false,
    async readJournal() {
      return { version: 1, applied: [] }
    },
    async readMigrationState() {
      return current
    },
    async readStoredOperation(_name, index) {
      return current?.operations.find((op) => op.operationIndex === index)
    },
    async readOperationOnEveryCopy(name, index) {
      return everyCopy ? { covered: true as const, op: await this.readStoredOperation(name, index) } : { covered: false as const }
    },
    async writeMigrationState(state) {
      writes.push(state)
      current = { ...state, operations: state.operations.map((op) => (op.fingerprint === undefined ? op : operationAsStored(op, fingerprints))) }
    },
    async appendEntry() {
    },
  }
  return { store, writes }
}

const SERVER_TIME_QUERY = 'query: SELECT toUnixTimestamp64Milli(now64(3)) AS now_ms, currentDatabase() AS database'

const NO_SLEEP = (_ms: number) => Promise.resolve()
const FIXED_NOW = () => 1_700_000_000_000

const BASE_INPUT = {
  pollIntervalMs: 0,
  sql: 'INSERT INTO t SELECT 1',
  migrationName: 'm.sql',
  migrationChecksum: 'deadbeef',
  statementIndex: 0,
  operationType: 'load_table_data',
  operationKey: 'table:t',
  beforeRetry: null,
} as const

// The id an earlier release gave a statement's first attempt.
const QUERY_ID = makeDeterministicQueryId(
  SERVER_DATABASE,
  '_chkit_migrations',
  BASE_INPUT.migrationName,
  BASE_INPUT.statementIndex,
)

function submittedQueryId(submitCalls: Array<{ queryId?: string }>): string {
  const id = submitCalls[0]?.queryId ?? ''
  expect(id).toMatch(UUID_SHAPE)
  expect(id).not.toBe(QUERY_ID)
  return id
}

function freshStateWith(op: OperationState): MigrationRowState {
  return {
    name: BASE_INPUT.migrationName,
    appliedAt: '1970-01-01 00:00:00.000',
    checksum: BASE_INPUT.migrationChecksum,
    chkitVersion: '',
    migrationCompleted: false,
    operations: [op],
  }
}

describe('applyAsyncStatement', () => {
  test('produces a deterministic UUID-shaped query_id from (database, journal table, migration, statement_index)', () => {
    const a = makeDeterministicQueryId('staging', '_chkit_migrations', '20260526_load.sql', 0)
    expect(makeDeterministicQueryId('staging', '_chkit_migrations', '20260526_load.sql', 0)).toBe(a)
    // chkit-py builds the same id (test_migrate_async_apply.py).
    expect(a).toBe('ff8138de-dce9-96af-69dc-cd30f8f4a7bb')
    const others = [
      makeDeterministicQueryId('staging', '_chkit_migrations', '20260526_load.sql', 1),
      makeDeterministicQueryId('staging', '_chkit_migrations', '20260526_other.sql', 0),
      makeDeterministicQueryId('prod', '_chkit_migrations', '20260526_load.sql', 0),
      makeDeterministicQueryId('staging', '_chkit_migrations_b', '20260526_load.sql', 0),
    ]
    expect(new Set([a, ...others]).size).toBe(5)
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  // chkit-py's test_migrate_async_apply.py runs the same cases.
  test('polls early in the first interval, without a log line, and then once per interval', async () => {
    const { db } = createFakeExecutor([
      { status: 'unknown' },
      { status: 'unknown' },
      { status: 'running', writtenRows: 0 },
      { status: 'running', writtenRows: 1 },
      { status: 'running', writtenRows: 2 },
      { status: 'running', writtenRows: 3 },
      { status: 'finished', writtenRows: 4, durationMs: 11_000 },
    ])
    const lines: string[] = []
    const sleeps: number[] = []
    await applyAsyncStatement({
      ...BASE_INPUT, pollIntervalMs: 5_000, db, journalStore: createFakeJournalStore().store, now: FIXED_NOW,
      log: (line) => lines.push(line), sleep: async (ms) => void sleeps.push(ms),
    })
    expect(sleeps).toEqual([250, 750, 1_500, 2_500, 5_000, 5_000])
    expect(lines.filter((line) => !line.includes('submitting')).map((line) => /written=\S+/.exec(line)?.[0])).toEqual(['written=2', 'written=3', 'written=4'])
  })

  test('a failed poll ends the early checks without a log line', async () => {
    const { db } = createFakeExecutor([
      { status: 'unknown' },
      new Error('HTTP 524: gateway timeout'),
      new Error('HTTP 524: gateway timeout'),
      { status: 'finished', writtenRows: 4, durationMs: 11_000 },
    ])
    const lines: string[] = []
    const sleeps: number[] = []
    await applyAsyncStatement({
      ...BASE_INPUT, pollIntervalMs: 5_000, db, journalStore: createFakeJournalStore().store, now: FIXED_NOW,
      log: (line) => lines.push(line), sleep: async (ms) => void sleeps.push(ms),
    })
    expect(sleeps).toEqual([250, 5_000, 5_000])
    expect(lines.filter((line) => line.includes('poll request failed'))).toHaveLength(1)
  })

  test('an unknown status in the first interval counts once toward the limit', async () => {
    const { db } = createFakeExecutor(Array.from({ length: 50 }, () => ({ status: 'unknown' as const })))
    const sleeps: number[] = []
    await expect(applyAsyncStatement({
      ...BASE_INPUT, pollIntervalMs: 5_000, db, journalStore: createFakeJournalStore().store, now: FIXED_NOW,
      log: () => {}, sleep: async (ms) => void sleeps.push(ms),
    })).rejects.toThrow('20× in a row')
    expect(sleeps.slice(0, 23).reduce((sum, ms) => sum + ms)).toBe(20 * 5_000)
  })

  test('first attempt: writes started, submits, polls to completion', async () => {
    const { db, statusCalls, submitCalls, commandCalls, events } = createFakeExecutor([
      { status: 'unknown' },
      { status: 'running', writtenRows: 50_000 },
      { status: 'finished', writtenRows: 100_000, durationMs: 8000 },
    ])
    const { store, writes } = createFakeJournalStore(null)
    const lines: string[] = []

    const result = await applyAsyncStatement({
      ...BASE_INPUT,
      db,
      journalStore: store,
      log: (line) => lines.push(line),
      sleep: NO_SLEEP,
      now: FIXED_NOW,
    })

    expect(result.kind).toBe('completed')
    expect(submitCalls).toHaveLength(1)
    const queryId = submittedQueryId(submitCalls)
    expect(commandCalls).toEqual([])
    expect(statusCalls).toHaveLength(3)
    // The in-flight check uses the id an earlier release would have used; the polls read the attempt's own.
    expect(statusCalls).toMatchObject([
      { queryId: QUERY_ID, afterTime: undefined },
      { queryId, afterTime: RETRY_BOUND },
      { queryId, afterTime: RETRY_BOUND },
    ])
    expect(events).toEqual([SERVER_TIME_QUERY, 'status', 'submit', 'status', 'status'])
    // Prepared, started and completed. Both started records are fenced before the submit.
    expect(writes).toHaveLength(3)
    expect(writes[0]?.operations[0]).toMatchObject({ status: 'started', queryId, lastError: PREPARED_RECORD_MARKER, attemptFenced: true })
    expect(writes[1]?.operations[0]).toMatchObject({ status: 'started', queryId, lastError: ATTEMPT_RECORD_MARKER, attemptFenced: true })
    expect(writes[2]?.operations[0]?.status).toBe('completed')
    expect(lines.some((line) => line.includes('submitting async'))).toBe(true)
  })

  test('refuses to resume in-progress async state when the migration checksum changed', async () => {
    const queryId = QUERY_ID
    const { db, statusCalls, submitCalls, commandCalls } = createFakeExecutor([])
    const { store, writes } = createFakeJournalStore(
      freshStateWith({
        operationIndex: 0,
        operationKey: BASE_INPUT.operationKey,
        operationType: BASE_INPUT.operationType,
        queryId,
        status: 'started',
        startedAt: '2026-05-26 12:00:00.000',
        finishedAt: null,
        lastError: '',
      }),
    )

    const attempt = applyAsyncStatement({
      ...BASE_INPUT,
      migrationChecksum: 'changed-checksum',
      beforeRetry: 'TRUNCATE TABLE t',
      db,
      journalStore: store,
      log: () => {},
      sleep: NO_SLEEP,
      now: FIXED_NOW,
    })
    await expect(attempt).rejects.toThrow(/in-progress async journal state/)
    await expect(attempt).rejects.toThrow(/chkit migrate --apply --retry m\.sql/)
    await expect(attempt).rejects.toMatchObject({ code: 'in_progress_checksum_mismatch' })

    expect(statusCalls).toEqual([])
    expect(submitCalls).toEqual([])
    expect(commandCalls).toEqual([])
    expect(writes).toEqual([])
  })

  test('completed-skip: prior operation marked completed → no submit, no command', async () => {
    const queryId = QUERY_ID
    const { db, statusCalls, submitCalls, commandCalls } = createFakeExecutor([])
    const { store, writes } = createFakeJournalStore(
      freshStateWith({
        operationIndex: 0,
        operationKey: BASE_INPUT.operationKey,
        operationType: BASE_INPUT.operationType,
        queryId,
        status: 'completed',
        startedAt: '2026-05-26 12:00:00.000',
        finishedAt: '2026-05-26 12:01:00.000',
        lastError: '',
      }),
    )
    const lines: string[] = []

    const result = await applyAsyncStatement({
      ...BASE_INPUT,
      db,
      journalStore: store,
      log: (line) => lines.push(line),
      sleep: NO_SLEEP,
      now: FIXED_NOW,
    })

    expect(result.kind).toBe('skipped')
    expect(submitCalls).toEqual([])
    expect(statusCalls).toEqual([])
    expect(commandCalls).toEqual([])
    expect(writes).toEqual([])
    expect(lines.some((line) => line.includes('already completed'))).toBe(true)
  })

  // An earlier release may have reused an unfenced id, so polls could take an earlier attempt's QueryFinish for this one's outcome.
  const LEGACY_ID = 'f2d1c4e0-1111-2222-3333-444455556666'
  const NOT_RECORDED = 'but its query id was not recorded by this chkit release for that attempt alone, so chkit cannot tell its outcome from system.query_log once it ends'
  const RECORDED_FAILED = 'but the journal records that attempt as failed, so chkit does not attach to it, and the next chkit migrate --apply runs the statement again (after its before-retry SQL, when it has one)'
  const runningPriors: Array<[string, MigrationRowState | null, string, string]> = [
    ['no journal record', null, QUERY_ID, NOT_RECORDED],
    ['an earlier release\'s started record', freshStateWith({
      operationIndex: 0, operationKey: BASE_INPUT.operationKey, operationType: BASE_INPUT.operationType,
      queryId: LEGACY_ID, status: 'started', startedAt: '2026-05-26 11:00:00.000', finishedAt: null, lastError: '', fingerprint: '',
    }), LEGACY_ID, NOT_RECORDED],
    ['a failed record', freshStateWith({
      operationIndex: 0, operationKey: BASE_INPUT.operationKey, operationType: BASE_INPUT.operationType,
      queryId: LEGACY_ID, status: 'failed', startedAt: '2026-05-26 11:00:00.000', finishedAt: '2026-05-26 11:00:01.000', lastError: 'boom', fingerprint: '',
    }), LEGACY_ID, RECORDED_FAILED],
  ]
  for (const [label, prior, checkedId, reason] of runningPriors) {
    test(`a running query under ${label} stops the run instead of attaching (#767)`, async () => {
      const { db, statusCalls, submitCalls, commandCalls } = createFakeExecutor([
        { status: 'running', writtenRows: 50, elapsedMs: RUNNING_ELAPSED_MS },
      ])
      const { store, writes } = createFakeJournalStore(prior)

      const run = applyAsyncStatement({
        ...BASE_INPUT,
        beforeRetry: 'TRUNCATE TABLE t',
        db,
        journalStore: store,
        log: () => {},
        sleep: NO_SLEEP,
        now: FIXED_NOW,
      })

      await expect(run).rejects.toMatchObject({
        code: 'async_outcome_unknown',
        message: `Async migration step load_table_data (statement 1 of m.sql, query_id ${checkedId}) is still running on the server, ${reason}. Nothing was submitted and no before-retry SQL ran. Wait for it to finish, or stop it with KILL QUERY WHERE query_id = '${checkedId}'. A stopped statement can still have applied effects (an ALTER's mutation keeps running, see system.mutations), so check what it applied and reconcile before you run chkit migrate --apply again: until its outcome is known, migrate stops with async_outcome_unknown.`,
      })
      expect(statusCalls).toEqual([{ queryId: checkedId, afterTime: undefined, everyReplica: true, runningOnly: true }])
      expect(submitCalls).toEqual([])
      expect(commandCalls).toEqual([])
      expect(writes).toEqual([])
    })
  }

  test('retry: prior failed op + query no longer running → run before-retry, then resubmit', async () => {
    const queryId = QUERY_ID
    const { db, sleep, statusCalls, submitCalls, commandCalls, events } = createFakeExecutor([
      { status: 'unknown' },
      { status: 'running', writtenRows: 25_000 },
      { status: 'finished', writtenRows: 100_000, durationMs: 3000 },
    ])
    const { store, writes } = createFakeJournalStore(
      freshStateWith({
        operationIndex: 0,
        operationKey: BASE_INPUT.operationKey,
        operationType: BASE_INPUT.operationType,
        queryId,
        status: 'failed',
        startedAt: '2026-05-26 10:00:00.000',
        finishedAt: '2026-05-26 10:05:00.000',
        lastError: 'Memory limit exceeded',
        attemptFenced: true,
      }),
    )
    const lines: string[] = []

    const result = await applyAsyncStatement({
      ...BASE_INPUT,
      beforeRetry: 'TRUNCATE TABLE t SETTINGS max_table_size_to_drop = 0',
      db,
      journalStore: store,
      log: (line) => lines.push(line),
      sleep,
      now: FIXED_NOW,
    })

    expect(result.kind).toBe('completed')
    expect(commandCalls).toEqual([
      { sql: 'TRUNCATE TABLE t SETTINGS max_table_size_to_drop = 0' },
    ])
    expect(statusCalls[0]?.queryId).toBe(queryId)
    expect(submitCalls).toHaveLength(1)
    const retryId = submittedQueryId(submitCalls)
    expect(statusCalls).toHaveLength(3)
    expect(statusCalls.slice(1)).toMatchObject([
      { queryId: retryId, afterTime: RETRY_BOUND },
      { queryId: retryId, afterTime: RETRY_BOUND },
    ])
    expect(events).toEqual([SERVER_TIME_QUERY, 'status', 'submit', 'status', 'status'])
    // The check that decides on the retry reads every replica; a poll skips one it cannot reach.
    expect(statusCalls.map((call) => call.everyReplica)).toEqual([true, undefined, undefined])
    expect(lines.some((line) => line.includes('running before-retry SQL'))).toBe(true)
    expect(lines.some((line) => line.includes('Memory limit exceeded'))).toBe(true)
    expect(writes).toHaveLength(3)
    expect(writes[1]?.operations[0]).toMatchObject({
      status: 'started',
      queryId: retryId,
      lastError: ATTEMPT_RECORD_MARKER,
      attemptFenced: true,
    })
    expect(writes[2]?.operations[0]).toMatchObject({ status: 'completed', queryId: retryId })
  })

  test('migrate --setting reaches the before-retry SQL and the resubmission (#321)', async () => {
    const queryId = QUERY_ID
    const { db, sleep, submitCalls, commandCalls } = createFakeExecutor([
      { status: 'unknown' },
      { status: 'finished', writtenRows: 1, durationMs: 10 },
    ])
    const { store } = createFakeJournalStore(
      freshStateWith({
        operationIndex: 0,
        operationKey: BASE_INPUT.operationKey,
        operationType: BASE_INPUT.operationType,
        queryId,
        status: 'failed',
        startedAt: '2026-05-26 10:00:00.000',
        finishedAt: '2026-05-26 10:05:00.000',
        lastError: 'boom',
        attemptFenced: true,
      }),
    )
    const settings = { max_table_size_to_drop: '0' }

    await applyAsyncStatement({
      ...BASE_INPUT,
      beforeRetry: 'TRUNCATE TABLE t',
      settings,
      db,
      journalStore: store,
      log: () => {},
      sleep,
      now: FIXED_NOW,
    })

    expect(commandCalls).toEqual([{ sql: 'TRUNCATE TABLE t', settings }])
    expect(submitCalls).toEqual([{ sql: BASE_INPUT.sql, queryId: submittedQueryId(submitCalls), settings }])
  })

  test('retry without before-retry SQL: still resubmits forward', async () => {
    const queryId = QUERY_ID
    const { db, sleep, submitCalls, commandCalls } = createFakeExecutor([
      { status: 'unknown' },
      { status: 'finished', writtenRows: 1, durationMs: 100 },
    ])
    const { store } = createFakeJournalStore(
      freshStateWith({
        operationIndex: 0,
        operationKey: BASE_INPUT.operationKey,
        operationType: BASE_INPUT.operationType,
        queryId,
        status: 'failed',
        startedAt: '2026-05-26 10:00:00.000',
        finishedAt: '2026-05-26 10:05:00.000',
        lastError: 'NETWORK_ERROR',
        attemptFenced: true,
      }),
    )

    await applyAsyncStatement({
      ...BASE_INPUT,
      beforeRetry: null,
      db,
      journalStore: store,
      log: () => {},
      sleep,
      now: FIXED_NOW,
    })

    expect(commandCalls).toEqual([])
    expect(submitCalls).toHaveLength(1)
  })

  // The attempt may still run on the unread replica, and a TRUNCATE or a resubmit would race it.
  for (const prior of ['started', 'failed'] as const) {
    test(`an in-flight check that cannot read every replica neither compensates nor resubmits (prior op: ${prior})`, async () => {
      const queryId = QUERY_ID
      const { db, statusCalls, submitCalls, commandCalls } = createFakeExecutor([
        new Error('ALL_CONNECTION_TRIES_FAILED: clickhouse-1'),
      ])
      const priorState = freshStateWith({
        operationIndex: 0,
        operationKey: BASE_INPUT.operationKey,
        operationType: BASE_INPUT.operationType,
        queryId,
        status: prior,
        startedAt: '2026-05-26 10:00:00.000',
        finishedAt: prior === 'started' ? null : '2026-05-26 10:05:00.000',
        lastError: '',
      })
      const { store, writes } = createFakeJournalStore(priorState)

      const run = applyAsyncStatement({
        ...BASE_INPUT,
        beforeRetry: 'TRUNCATE TABLE t',
        db,
        journalStore: store,
        log: () => {},
        sleep: NO_SLEEP,
        now: FIXED_NOW,
      })

      await expect(run).rejects.toThrow(
        /could not check whether a previous attempt is still running \(ALL_CONNECTION_TRIES_FAILED: clickhouse-1\)\. Nothing was resubmitted and no before-retry SQL ran/,
      )
      expect(statusCalls).toEqual([{ queryId, afterTime: undefined, everyReplica: true, runningOnly: true }])
      expect(commandCalls).toEqual([])
      expect(submitCalls).toEqual([])
      expect(writes).toEqual([])
      expect(await store.readMigrationState(BASE_INPUT.migrationName)).toEqual(priorState)
    })
  }

  // A statement that fails while it runs can leave some of its writes applied.
  test('polling-failure: a query that fails while it runs keeps its fenced record and stops the run', async () => {
    const { db } = createFakeExecutor([
      { status: 'unknown' },
      { status: 'running' },
      { status: 'failed', error: 'NETWORK_ERROR: broken pipe' },
    ])
    const { store, writes } = createFakeJournalStore(null)

    await expect(
      applyAsyncStatement({
        ...BASE_INPUT,
        db,
        journalStore: store,
        log: () => {},
        sleep: NO_SLEEP,
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({
      code: 'async_outcome_unknown',
      message: expect.stringContaining('failed while it ran: NETWORK_ERROR: broken pipe. A statement that fails while it runs can leave some of its writes applied'),
    })

    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started'])
    expect(await store.readStoredOperation(BASE_INPUT.migrationName, 0)).toMatchObject({ lastError: ATTEMPT_RECORD_MARKER, attemptFenced: true })
  })

  // The server logs a statement it rejects before it starts as ExceptionBeforeStart under the attempt's id.
  test('a statement the server rejects before it starts is recorded failed from query_log (SQL parse failure case)', async () => {
    const { db } = createFakeExecutor(
      [{ status: 'unknown' }, { status: 'unknown' }, { status: 'failed', error: 'Syntax error: failed at position 1', beforeStart: true }],
      { failSubmit: () => new Error('Syntax error: failed at position 1') },
    )
    const { store, writes } = createFakeJournalStore(null)
    const lines: string[] = []

    await expect(
      applyAsyncStatement({
        ...BASE_INPUT,
        sql: 'INSERT INTO t SELECT FROM',
        db,
        journalStore: store,
        log: (line) => lines.push(line),
        sleep: NO_SLEEP,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow(/Syntax error/)
    const queryId = writes[0]?.operations[0]?.queryId ?? ''
    expect(queryId).toMatch(UUID_SHAPE)

    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started', 'failed'])
    expect(writes[2]?.operations[0]).toMatchObject({ lastError: 'Syntax error: failed at position 1', attemptFenced: true })
    expect(lines).toEqual([
      `  load_table_data: submitting async (query_id=${queryId})`,
      '  load_table_data: status unknown — still polling (elapsed 0s)',
    ])
  })

  for (const [submitFails, deferSubmit] of [
    [true, false],
    [true, true],
    [false, false],
  ] as const) {
    test(`polling that exhausts its budget names the submit error (submit fails: ${submitFails}, deferred: ${deferSubmit})`, async () => {
      const { db, submitCalls } = createFakeExecutor(
        [
          { status: 'unknown' },
          ...Array.from({ length: 21 }, () => new Error('HTTP 502: bad gateway')),
        ],
        submitFails ? { failSubmit: () => new Error('Authentication failed'), deferSubmit } : {},
      )
      const { store, writes } = createFakeJournalStore(null)

      const submitTail = submitFails && !deferSubmit ? ', and the submit request failed (Authentication failed)' : ''
      const error = await applyAsyncStatement({
        ...BASE_INPUT,
        db,
        journalStore: store,
        log: () => {},
        sleep: NO_SLEEP,
        now: FIXED_NOW,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      )
      expect(error).toMatchObject({ code: 'async_outcome_unknown' })
      expect((error as Error).message).toContain(
        `(statement 1 of m.sql, query_id ${submittedQueryId(submitCalls)}): the journal records an attempt of it and no replica runs it, but chkit cannot tell whether it finished: polling failed 21× in a row (HTTP 502: bad gateway)${submitTail}. Nothing was submitted`,
      )
      expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started'])
    })
  }

  test('a submit that fails while the query runs completes with the poller lines only', async () => {
    const { db, submitCalls } = createFakeExecutor(
      [
        { status: 'unknown' },
        { status: 'running', writtenRows: 9, writtenBytes: 72 },
        { status: 'finished', writtenRows: 16, writtenBytes: 128, durationMs: 8000 },
      ],
      { failSubmit: () => new Error('HTTP 524: error code: 524') },
    )
    const { store, writes } = createFakeJournalStore(null)
    const lines: string[] = []

    const result = await applyAsyncStatement({
      ...BASE_INPUT,
      db,
      journalStore: store,
      log: (line) => lines.push(line),
      sleep: NO_SLEEP,
      now: FIXED_NOW,
    })

    expect(result.kind).toBe('completed')
    expect(submitCalls).toHaveLength(1)
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started', 'completed'])
    expect(lines).toEqual([
      `  load_table_data: submitting async (query_id=${submittedQueryId(submitCalls)})`,
      '  load_table_data: written=9 rows (72 B), elapsed 0s',
      '  load_table_data: finished — written=16 rows (128 B) in 8s',
    ])
  })

  // query_log is flushed on a timer, so a poll can find the ended query neither running nor logged.
  test('a submit that fails after a poll found the query running waits for query_log', async () => {
    const { db, submitCalls } = createFakeExecutor(
      [
        { status: 'unknown' },
        { status: 'running', writtenRows: 9, writtenBytes: 72 },
        { status: 'unknown' },
        { status: 'finished', writtenRows: 16, writtenBytes: 128, durationMs: 8000 },
      ],
      { failSubmit: () => new Error('error code: 524') },
    )
    const { store, writes } = createFakeJournalStore(null)
    const lines: string[] = []

    const result = await applyAsyncStatement({
      ...BASE_INPUT,
      db,
      journalStore: store,
      log: (line) => lines.push(line),
      sleep: NO_SLEEP,
      now: FIXED_NOW,
    })

    expect(result.kind).toBe('completed')
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started', 'completed'])
    expect(lines).toEqual([
      `  load_table_data: submitting async (query_id=${submittedQueryId(submitCalls)})`,
      '  load_table_data: written=9 rows (72 B), elapsed 0s',
      '  load_table_data: status unknown — still polling (elapsed 0s)',
      '  load_table_data: finished — written=16 rows (128 B) in 8s',
    ])
  })

  for (const [label, failSubmit] of [
    ['a submit that fails after a poll found the query running', () => new Error('error code: 524')],
    ['a submit whose error only names a refused connection', () => new Error('Could not connect to ClickHouse at http://127.0.0.1:1 (connection refused)')],
    ['an acknowledged submit', undefined],
  ] as const) {
    test(`${label} stops with async_outcome_unknown after the unknown-poll budget`, async () => {
      const { db, statusCalls, submitCalls, commandCalls } = createFakeExecutor(
        [
          { status: 'unknown' },
          { status: 'running', writtenRows: 9, writtenBytes: 72 },
          ...Array.from({ length: 21 }, () => ({ status: 'unknown' as const })),
          // The final check of every replica, then 5 rechecks while query_log is flushed.
          ...Array.from({ length: 6 }, () => ({ status: 'unknown' as const })),
        ],
        failSubmit ? { failSubmit } : {},
      )
      const { store, writes } = createFakeJournalStore(null)

      const run = applyAsyncStatement({
        ...BASE_INPUT,
        db,
        journalStore: store,
        log: () => {},
        sleep: NO_SLEEP,
        now: FIXED_NOW,
      })

      const tail = failSubmit ? `, and the submit request failed (${failSubmit().message})` : ''
      await expect(run).rejects.toMatchObject({
        code: 'async_outcome_unknown',
        message: expect.stringContaining(`chkit cannot tell whether it finished: polling found it neither running nor in system.query_log 20× in a row${tail}. Nothing was submitted`),
      })
      expect(submitCalls).toHaveLength(1)
      expect(statusCalls.slice(-6).every((call) => call.everyReplica === true && call.queryId === submitCalls[0]?.queryId)).toBe(true)
      expect(commandCalls).toEqual([])
      expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started'])
    })
  }

  test('a submit that never reached the server goes back to prepared and stops at once', async () => {
    const notSent = new SubmitNotSentError('Could not connect to ClickHouse at http://127.0.0.1:1 (connection refused)')
    const { db, statusCalls, submitCalls, commandCalls } = createFakeExecutor([{ status: 'unknown' }], { failSubmit: () => notSent })
    const { store, writes } = createFakeJournalStore(null)

    const error = await applyAsyncStatement({ ...BASE_INPUT, db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }).catch((caught: unknown) => caught)

    expect(error).toMatchObject({
      message: `Async migration step load_table_data (query_id ${submittedQueryId(submitCalls)}) was not sent: the submit request never reached ClickHouse (Could not connect to ClickHouse at http://127.0.0.1:1 (connection refused)), so it was not submitted. Re-run \`chkit migrate --apply\`: an attempt that was never sent runs again.`,
      cause: notSent,
    })
    expect(submitCalls).toHaveLength(1)
    expect(statusCalls).toHaveLength(1)
    expect(commandCalls).toEqual([])
    expect(writes.map((state) => state.operations[0]?.lastError)).toEqual([PREPARED_RECORD_MARKER, ATTEMPT_RECORD_MARKER, PREPARED_RECORD_MARKER])
    expect(writes[2]?.operations[0]?.queryId).toBe(submittedQueryId(submitCalls))
  })

  test('a not-sent submit error after a poll found the query running keeps the started record', async () => {
    const fake = createFakeExecutor([
      { status: 'unknown' },
      { status: 'running', writtenRows: 9, writtenBytes: 72 },
      ...Array.from({ length: 20 + 6 }, () => ({ status: 'unknown' as const })),
    ])
    let reject: (error: Error) => void = () => {}
    const db = {
      ...fake.db,
      submit: () => new Promise((_resolve, rejectSubmit) => {
        reject = rejectSubmit
      }),
      queryStatus: async (queryId: string, opts?: QueryStatusOptions) => {
        const status = await fake.db.queryStatus(queryId, opts)
        if (status.status === 'running') reject(new SubmitNotSentError('Could not connect to ClickHouse at http://127.0.0.1:1 (connection refused)'))
        return status
      },
    } as unknown as ClickHouseExecutor
    const { store, writes } = createFakeJournalStore(null)

    await expect(
      applyAsyncStatement({ ...BASE_INPUT, db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: expect.stringContaining('20× in a row, and the submit request failed (Could not connect') })
    expect(writes.map((state) => state.operations[0]?.lastError)).toEqual([PREPARED_RECORD_MARKER, ATTEMPT_RECORD_MARKER])
  })

  test('a not-sent submit error after the final check found the query running keeps the started record', async () => {
    const fake = createFakeExecutor([
      { status: 'unknown' },
      ...Array.from({ length: 20 }, () => ({ status: 'unknown' as const })),
      { status: 'running', writtenRows: 9, writtenBytes: 72 },
      { status: 'finished', writtenRows: 16, writtenBytes: 128, durationMs: 8000 },
    ])
    let reject: (error: Error) => void = () => {}
    const db = {
      ...fake.db,
      submit: () => new Promise((_resolve, rejectSubmit) => {
        reject = rejectSubmit
      }),
      queryStatus: async (queryId: string, opts?: QueryStatusOptions) => {
        const status = await fake.db.queryStatus(queryId, opts)
        if (opts?.everyReplica === true) reject(new SubmitNotSentError('Could not connect to ClickHouse at http://127.0.0.1:1 (connection refused)'))
        return status
      },
    } as unknown as ClickHouseExecutor
    const { store, writes } = createFakeJournalStore(null)

    const result = await applyAsyncStatement({ ...BASE_INPUT, db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW })

    expect(result.kind).toBe('completed')
    expect(writes.map((state) => state.operations[0]?.lastError)).toEqual([PREPARED_RECORD_MARKER, ATTEMPT_RECORD_MARKER, ''])
  })

  test('a submit that never settles is aborted, and the run stops with async_outcome_unknown', async () => {
    const fake = createFakeExecutor([
      { status: 'unknown' },
      ...Array.from({ length: 20 + 6 }, () => ({ status: 'unknown' as const })),
    ])
    let signal: AbortSignal | undefined
    const db = {
      ...fake.db,
      submit: (_sql: string, _queryId?: string, _settings?: unknown, options?: { signal?: AbortSignal }) => {
        signal = options?.signal
        return new Promise(() => {})
      },
    } as unknown as ClickHouseExecutor
    const { store, writes } = createFakeJournalStore(null)

    await expect(
      applyAsyncStatement({ ...BASE_INPUT, db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: expect.stringContaining('20× in a row') })
    expect(signal?.aborted).toBe(true)
    // The check before the submit, 20 polls, then the final check and 5 rechecks.
    expect(fake.statusCalls).toHaveLength(1 + 20 + 6)
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started'])
  })

  for (const [label, statuses, calls] of [
    [
      'polling failed 21× in a row (HTTP 502: bad gateway)',
      [{ status: 'unknown' as const }, ...Array.from({ length: 21 }, () => new Error('HTTP 502: bad gateway'))],
      1 + 21,
    ],
    [
      'the final check of every replica failed (HTTP 502: bad gateway)',
      [
        { status: 'unknown' as const },
        ...Array.from({ length: 20 }, () => ({ status: 'unknown' as const })),
        new Error('HTTP 502: bad gateway'),
      ],
      1 + 20 + 1,
    ],
  ] as const) {
    test(`a submit that never settles is aborted when ${label}`, async () => {
      const fake = createFakeExecutor([...statuses])
      let signal: AbortSignal | undefined
      const db = {
        ...fake.db,
        submit: (_sql: string, _queryId?: string, _settings?: unknown, options?: { signal?: AbortSignal }) => {
          signal = options?.signal
          return new Promise(() => {})
        },
      } as unknown as ClickHouseExecutor
      const { store, writes } = createFakeJournalStore(null)

      await expect(
        applyAsyncStatement({ ...BASE_INPUT, db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
      ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: expect.stringContaining(label) })
      expect(signal?.aborted).toBe(true)
      expect(fake.statusCalls).toHaveLength(calls)
      expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started'])
    })
  }

  test('a failure while it runs aborts a submit that never settles and stops with async_outcome_unknown', async () => {
    const fake = createFakeExecutor([
      { status: 'unknown' },
      { status: 'failed', error: 'Code: 395. throwIf', beforeStart: false },
    ])
    let signal: AbortSignal | undefined
    const db = {
      ...fake.db,
      submit: (_sql: string, _queryId?: string, _settings?: unknown, options?: { signal?: AbortSignal }) => {
        signal = options?.signal
        return new Promise(() => {})
      },
    } as unknown as ClickHouseExecutor
    const { store, writes } = createFakeJournalStore(null)

    await expect(
      applyAsyncStatement({ ...BASE_INPUT, db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: expect.stringContaining('failed while it ran') })
    expect(signal?.aborted).toBe(true)
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started'])
  })

  for (const [label, status] of [
    ['QueryFinish', { status: 'finished' as const, writtenRows: 1, durationMs: 10 }],
    ['ExceptionBeforeStart', { status: 'failed' as const, error: 'Code: 60. UNKNOWN_TABLE', beforeStart: true }],
  ] as const) {
    test(`a ${label} journals the outcome and aborts a submit that never settles`, async () => {
      const fake = createFakeExecutor([{ status: 'unknown' }, status])
      let signal: AbortSignal | undefined
      const db = {
        ...fake.db,
        submit: (_sql: string, _queryId?: string, _settings?: unknown, options?: { signal?: AbortSignal }) => {
          signal = options?.signal
          return new Promise(() => {})
        },
      } as unknown as ClickHouseExecutor
      const { store, writes } = createFakeJournalStore(null)

      const run = applyAsyncStatement({ ...BASE_INPUT, db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW })
      if (label === 'QueryFinish') expect((await run).kind).toBe('completed')
      else await expect(run).rejects.toThrow('UNKNOWN_TABLE')
      expect(signal?.aborted).toBe(true)
      expect(writes.at(-1)?.operations[0]?.status).toBe(label === 'QueryFinish' ? 'completed' : 'failed')
    })
  }

  for (const [label, status] of [
    ['QueryFinish', { status: 'finished' as const, writtenRows: 1, durationMs: 10 }],
    ['ExceptionBeforeStart', { status: 'failed' as const, error: 'Code: 60. UNKNOWN_TABLE', beforeStart: true }],
  ] as const) {
    test(`a rejected journal write after a ${label} aborts a submit that never settles`, async () => {
      const fake = createFakeExecutor([{ status: 'unknown' }, status])
      let signal: AbortSignal | undefined
      const db = {
        ...fake.db,
        submit: (_sql: string, _queryId?: string, _settings?: unknown, options?: { signal?: AbortSignal }) => {
          signal = options?.signal
          return new Promise(() => {})
        },
      } as unknown as ClickHouseExecutor
      const { store } = createFakeJournalStore(null)
      const write = store.writeMigrationState.bind(store)
      store.writeMigrationState = async (state) => {
        if (state.operations[0]?.status !== 'started') throw new Error('journal write rejected')
        await write(state)
      }

      await expect(
        applyAsyncStatement({ ...BASE_INPUT, db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
      ).rejects.toThrow('journal write rejected')
      expect(signal?.aborted).toBe(true)
    })
  }

  // An ExceptionBeforeStart of a statement other than a SELECT or an INSERT is no proof that it applied nothing.
  test('an ALTER rejected before it started while polling keeps its fenced record and stops', async () => {
    const fake = createFakeExecutor([
      { status: 'unknown' },
      { status: 'failed', error: 'Code: 341. DB::Exception: Value passed to throwIf', beforeStart: true },
    ])
    const { store, writes } = createFakeJournalStore(null)

    await expect(
      applyAsyncStatement({ ...BASE_INPUT, sql: 'ALTER TABLE t UPDATE v = throwIf(k = 4) WHERE 1', db: fake.db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: expect.stringContaining('system.mutations') })
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started'])
    expect(fake.commandCalls).toEqual([])
  })

  test('a failed query tracking write before the submit puts the attempt back to prepared', async () => {
    const fake = createFakeExecutor([{ status: 'unknown' }])
    const { store, writes } = createFakeJournalStore(null)
    const queryTracker = {
      async recordAsync() {
        throw new Error('tracking write failed')
      },
    } as unknown as NonNullable<Parameters<typeof applyAsyncStatement>[0]['queryTracker']>

    await expect(
      applyAsyncStatement({ ...BASE_INPUT, db: fake.db, journalStore: store, queryTracker, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
    ).rejects.toThrow('tracking write failed')
    expect(fake.submitCalls).toEqual([])
    expect(writes.map((state) => state.operations[0]?.lastError)).toEqual([PREPARED_RECORD_MARKER, ATTEMPT_RECORD_MARKER, PREPARED_RECORD_MARKER])
  })

  test('a revert to prepared that fails names the abandon', async () => {
    const fake = createFakeExecutor([{ status: 'unknown' }])
    const { store, writes } = createFakeJournalStore(null)
    const write = store.writeMigrationState.bind(store)
    store.writeMigrationState = async (state) => {
      if (writes.length === 2) throw new Error('journal unavailable')
      await write(state)
    }
    const queryTracker = {
      async recordAsync() {
        throw new Error('tracking write failed')
      },
    } as unknown as NonNullable<Parameters<typeof applyAsyncStatement>[0]['queryTracker']>

    const error = await applyAsyncStatement({ ...BASE_INPUT, db: fake.db, journalStore: store, queryTracker, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('tracking write failed')
    expect((error as Error).message).toContain('journal unavailable')
    expect((error as Error).message).toContain('run chkit migrate --apply --abandon m.sql')
    expect(fake.submitCalls).toEqual([])
  })

  test('a failed poll request resets the unknown-poll count', async () => {
    const fake = createFakeExecutor([
      { status: 'unknown' },
      ...Array.from({ length: 19 }, () => ({ status: 'unknown' as const })),
      new Error('HTTP 502: bad gateway'),
      ...Array.from({ length: 19 }, () => ({ status: 'unknown' as const })),
      { status: 'finished', writtenRows: 1, durationMs: 10 },
    ])
    const { store } = createFakeJournalStore(null)

    const result = await applyAsyncStatement({ ...BASE_INPUT, db: fake.db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW })

    expect(result.kind).toBe('completed')
    expect(fake.statusCalls.every((call) => call.everyReplica !== true || call === fake.statusCalls[0])).toBe(true)
  })

  test('a run without the migrate lock stops before an async statement with async_needs_lock', async () => {
    const fake = createFakeExecutor([{ status: 'unknown' }])
    const { store, writes } = createFakeJournalStore(null)

    await expect(
      applyAsyncStatement({ ...BASE_INPUT, locklessBootstrap: true, db: fake.db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
    ).rejects.toMatchObject({ code: 'async_needs_lock', message: expect.stringContaining('Run chkit migrate --apply again') })
    expect(fake.submitCalls).toEqual([])
    expect(writes).toEqual([])
  })

  describe('with CHKIT_MIGRATE_LOCK=off', () => {
    const saved = { lock: process.env.CHKIT_MIGRATE_LOCK, accept: process.env.CHKIT_MIGRATE_ASYNC_WITHOUT_LOCK }
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    afterEach(() => {
      restore('CHKIT_MIGRATE_LOCK', saved.lock)
      restore('CHKIT_MIGRATE_ASYNC_WITHOUT_LOCK', saved.accept)
    })

    test('a run stops before an async statement with async_needs_lock', async () => {
      process.env.CHKIT_MIGRATE_LOCK = 'off'
      delete process.env.CHKIT_MIGRATE_ASYNC_WITHOUT_LOCK
      const fake = createFakeExecutor([{ status: 'unknown' }])
      const { store, writes } = createFakeJournalStore(null)

      await expect(
        applyAsyncStatement({ ...BASE_INPUT, db: fake.db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
      ).rejects.toMatchObject({ code: 'async_needs_lock', message: expect.stringContaining('CHKIT_MIGRATE_ASYNC_WITHOUT_LOCK=1') })
      expect(fake.submitCalls).toEqual([])
      expect(writes).toEqual([])
    })

    test('CHKIT_MIGRATE_ASYNC_WITHOUT_LOCK=1 submits the statement', async () => {
      process.env.CHKIT_MIGRATE_LOCK = 'off'
      process.env.CHKIT_MIGRATE_ASYNC_WITHOUT_LOCK = '1'
      const fake = createFakeExecutor([{ status: 'unknown' }, { status: 'finished', writtenRows: 1, durationMs: 10 }])
      const { store } = createFakeJournalStore(null)

      const result = await applyAsyncStatement({ ...BASE_INPUT, db: fake.db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW })

      expect(result.kind).toBe('completed')
      expect(fake.submitCalls).toHaveLength(1)
    })
  })

  test('an attach that polls unknown past the budget stops with async_outcome_unknown', async () => {
    const ownId = '0b7f9a52-3c1d-4e8f-9a6b-2d4c8e1f7a30'
    const { db, submitCalls } = createFakeExecutor([
      { status: 'running', writtenRows: 1 },
      ...Array.from({ length: 21 + 6 }, () => ({ status: 'unknown' as const })),
    ])
    const { store, writes } = createFakeJournalStore(
      freshStateWith({
        operationIndex: 0, operationKey: BASE_INPUT.operationKey, operationType: BASE_INPUT.operationType,
        queryId: ownId, status: 'started', startedAt: '2026-05-26 10:00:00.000', finishedAt: null,
        lastError: ATTEMPT_RECORD_MARKER, fingerprint: 'v1:load', attemptFenced: true,
      }),
    )

    await expect(
      applyAsyncStatement({ ...BASE_INPUT, fingerprint: 'v1:load', db, journalStore: store, log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown' })
    expect(submitCalls).toEqual([])
    expect(writes).toEqual([])
  })

  // query_log still holds an earlier attempt's QueryFinish under the id an earlier release gave a first attempt, also after `migrate --abandon`.
  for (const prior of ['none', 'abandoned'] as const) {
    test(`a new submission ignores query_log entries of an earlier attempt (prior op: ${prior})`, async () => {
      const queryId = QUERY_ID
      // One 5 s poll interval earlier: the youngest it can be once a previous run polled it to its end.
      const staleQueryStartSec = Math.floor((SERVER_NOW_MS - 5_000) / 1000)
      const statusCalls: StatusCall[] = []
      const clock = { ms: SERVER_NOW_MS }
      const db = {
        async query() {
          return [{ now_ms: clock.ms, database: SERVER_DATABASE }]
        },
        async submit() {
          throw new Error("Unknown table expression identifier 'default.src_typo'")
        },
        // system.query_log compares query_start_time in whole seconds.
        async queryStatus(id: string, opts?: { afterTime?: string }): Promise<QueryStatus> {
          statusCalls.push({ queryId: id, afterTime: opts?.afterTime })
          if (id !== queryId) return opts?.runningOnly ? { status: 'unknown' } : { status: 'failed', error: "Unknown table expression identifier 'default.src_typo'", beforeStart: true }
          const afterSec = opts?.afterTime === undefined ? 0 : Math.floor(Date.parse(opts.afterTime) / 1000)
          return staleQueryStartSec >= afterSec
            ? { status: 'finished', writtenRows: 2, durationMs: 10 }
            : { status: 'unknown' }
        },
        async command() {},
      } as unknown as ClickHouseExecutor
      const { store, writes } = createFakeJournalStore(
        prior === 'none'
          ? null
          : freshStateWith({
              operationIndex: 0,
              operationKey: BASE_INPUT.operationKey,
              operationType: BASE_INPUT.operationType,
              queryId,
              status: 'failed',
              startedAt: '2023-11-14 22:14:00.000',
              finishedAt: '2023-11-14 22:14:01.000',
              lastError: 'abandoned via chkit migrate --abandon (was completed)',
            }),
      )

      await expect(
        applyAsyncStatement({
          ...BASE_INPUT,
          db,
          journalStore: store,
          log: () => {},
          sleep: async (ms) => {
            clock.ms += ms
          },
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(/src_typo/)

      const poll = { queryId: statusCalls[1]?.queryId ?? '', afterTime: RETRY_BOUND }
      expect(poll.queryId).toMatch(UUID_SHAPE)
      expect(poll.queryId).not.toBe(queryId)
      expect(statusCalls.slice(1).every((call) => call.queryId === poll.queryId && call.afterTime === poll.afterTime)).toBe(true)
      expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started', 'failed'])
    })
  }

  test('accepts a changed checksum when no statement completed or started (#233)', async () => {
    const queryId = QUERY_ID
    const { db, sleep, submitCalls, commandCalls } = createFakeExecutor([
      { status: 'unknown' },
      { status: 'finished', writtenRows: 1, durationMs: 100 },
    ])
    const { store, writes } = createFakeJournalStore(
      freshStateWith({
        operationIndex: 0,
        operationKey: BASE_INPUT.operationKey,
        operationType: BASE_INPUT.operationType,
        queryId,
        status: 'failed',
        startedAt: '2026-05-26 10:00:00.000',
        finishedAt: '2026-05-26 10:05:00.000',
        lastError: 'Memory limit exceeded',
        attemptFenced: true,
      }),
    )

    const result = await applyAsyncStatement({
      ...BASE_INPUT,
      migrationChecksum: 'changed-checksum',
      beforeRetry: 'TRUNCATE TABLE t',
      db,
      journalStore: store,
      log: () => {},
      sleep,
      now: FIXED_NOW,
    })

    expect(result.kind).toBe('completed')
    expect(commandCalls).toEqual([{ sql: 'TRUNCATE TABLE t' }])
    expect(submitCalls).toHaveLength(1)
    expect(writes.map((state) => state.checksum)).toEqual(['changed-checksum', 'changed-checksum', 'changed-checksum'])
  })
})

// chkit-py has the same table (test_migrate_async_apply.py). toFixed takes the larger candidate on a tie, Math.round the one closer to +∞.
// Exact ties: 1.25, 1.125, 2.5, 0.5. Just below a tie in binary: 1.15, 1.005, 2.675. Just above: 1.35.
const ROUNDING_CASES: Array<{
  rows: number
  bytes: number
  durationMs: number
  progress: string
  finished: string
}> = [
  { rows: 999, bytes: 1000, durationMs: 0, progress: '999 rows (1000 B)', finished: '999 rows (1000 B) in 0s' },
  { rows: 1000, bytes: 1024, durationMs: 499, progress: '1.0K rows (1.0 KiB)', finished: '1.0K rows (1.0 KiB) in 0s' },
  { rows: 1005, bytes: 1029, durationMs: 500, progress: '1.0K rows (1.0 KiB)', finished: '1.0K rows (1.0 KiB) in 1s' },
  { rows: 1050, bytes: 1075, durationMs: 1499, progress: '1.1K rows (1.0 KiB)', finished: '1.1K rows (1.0 KiB) in 1s' },
  { rows: 1150, bytes: 1177, durationMs: 1500, progress: '1.1K rows (1.1 KiB)', finished: '1.1K rows (1.1 KiB) in 2s' },
  { rows: 1250, bytes: 1280, durationMs: 2500, progress: '1.3K rows (1.3 KiB)', finished: '1.3K rows (1.3 KiB) in 3s' },
  { rows: 1350, bytes: 3584, durationMs: 3500, progress: '1.4K rows (3.5 KiB)', finished: '1.4K rows (3.5 KiB) in 4s' },
  { rows: 999_950, bytes: 1_048_575, durationMs: 123_456_500, progress: '1000.0K rows (1024.0 KiB)', finished: '1000.0K rows (1024.0 KiB) in 123457s' },
  { rows: 1_005_000, bytes: 1_310_720, durationMs: 4500, progress: '1.00M rows (1.3 MiB)', finished: '1.00M rows (1.3 MiB) in 5s' },
  { rows: 1_125_000, bytes: 1_079_194_419, durationMs: 5500, progress: '1.13M rows (1.01 GiB)', finished: '1.13M rows (1.01 GiB) in 6s' },
  { rows: 2_675_000, bytes: 1_207_959_552, durationMs: 6500, progress: '2.67M rows (1.13 GiB)', finished: '2.67M rows (1.13 GiB) in 7s' },
  { rows: 1, bytes: 1, durationMs: 1_000_000_500, progress: '1 rows (1 B)', finished: '1 rows (1 B) in 1000001s' },
  // UInt64 max: query_status reads it as the nearest double.
  {
    rows: Number('18446744073709551615'),
    bytes: Number('18446744073709551615'),
    durationMs: Number('18446744073709551615'),
    progress: '18446744073709.55M rows (17179869184.00 GiB)',
    finished: '18446744073709.55M rows (17179869184.00 GiB) in 18446744073709550s',
  },
  // A tie only after the exact integer division; as a double it is just below.
  {
    rows: 1,
    bytes: 1,
    durationMs: 36_028_797_018_964_500,
    progress: '1 rows (1 B)',
    finished: '1 rows (1 B) in 36028797018964s',
  },
]

describe('applyAsyncStatement progress rounding', () => {
  test.each(ROUNDING_CASES)(
    'rows=$rows bytes=$bytes durationMs=$durationMs',
    async ({ rows, bytes, durationMs, progress, finished }) => {
      const { db } = createFakeExecutor([
        { status: 'unknown' },
        { status: 'running', writtenRows: rows, writtenBytes: bytes },
        { status: 'finished', writtenRows: rows, writtenBytes: bytes, durationMs },
      ])
      const { store } = createFakeJournalStore(null)
      const lines: string[] = []

      await applyAsyncStatement({
        ...BASE_INPUT,
        db,
        journalStore: store,
        log: (line) => lines.push(line),
        sleep: NO_SLEEP,
        now: FIXED_NOW,
      })

      expect(lines.filter((line) => line.includes('written='))).toEqual([
        `  load_table_data: written=${progress}, elapsed 0s`,
        `  load_table_data: finished — written=${finished}`,
      ])
    },
  )
})

describe('applyAsyncStatement with recorded fingerprints', () => {
  const abandonedRunning = (fingerprint: string): MigrationRowState =>
    freshStateWith({
      operationIndex: 0,
      operationKey: BASE_INPUT.operationKey,
      operationType: BASE_INPUT.operationType,
      queryId: QUERY_ID,
      status: 'failed',
      startedAt: '2026-05-26 11:00:00.000',
      finishedAt: '2026-05-26 11:00:01.000',
      lastError: 'abandoned via chkit migrate --abandon (was started)',
      fingerprint,
    })

  test('refuses to attach to a running attempt of other SQL', async () => {
    const { db, submitCalls } = createFakeExecutor([{ status: 'running', elapsedMs: RUNNING_ELAPSED_MS }])
    const { store, writes } = createFakeJournalStore(abandonedRunning('v1:old'))

    await expect(
      applyAsyncStatement({
        ...BASE_INPUT,
        fingerprint: 'v1:new',
        db,
        journalStore: store,
        log: () => {},
        sleep: NO_SLEEP,
        now: FIXED_NOW,
      }),
    ).rejects.toThrow(
      `an earlier attempt with different SQL is still running on the server. Wait for it to finish, or stop it with KILL QUERY WHERE query_id = '${QUERY_ID}'. A stopped statement can still have applied effects`,
    )
    expect(submitCalls).toEqual([])
    expect(writes).toEqual([])
  })

  test('refuses to skip a completed record of other SQL', async () => {
    const { db } = createFakeExecutor([])
    const { store } = createFakeJournalStore({
      ...abandonedRunning('v1:old'),
      operations: [{ ...abandonedRunning('v1:old').operations[0], status: 'completed', lastError: '' } as OperationState],
    })

    await expect(
      applyAsyncStatement({
        ...BASE_INPUT,
        fingerprint: 'v1:new',
        db,
        journalStore: store,
        log: () => {},
        sleep: NO_SLEEP,
        now: FIXED_NOW,
      }),
    ).rejects.toMatchObject({ code: 'statement_split_changed' })
  })
})

describe('applyAsyncStatement re-run of a started step', () => {
  const OWN_ID = '0b7f9a52-3c1d-4e8f-9a6b-2d4c8e1f7a30'
  const startedRecord = (overrides: Partial<OperationState> = {}): MigrationRowState =>
    freshStateWith({
      operationIndex: 0,
      operationKey: BASE_INPUT.operationKey,
      operationType: BASE_INPUT.operationType,
      queryId: OWN_ID,
      status: 'started',
      startedAt: '2026-05-26 10:00:00.000',
      finishedAt: null,
      lastError: ATTEMPT_RECORD_MARKER,
      fingerprint: 'v1:load',
      attemptFenced: true,
      ...overrides,
    })

  function clockedExecutor(statuses: Array<QueryStatus | Error>, options: { failSubmit?: () => Error } = {}) {
    const clock = { ms: SERVER_NOW_MS }
    const sleeps: number[] = []
    const fake = createFakeExecutor(statuses, { ...options, clock })
    const sleep = async (ms: number) => {
      sleeps.push(ms)
      clock.ms += ms
    }
    return { ...fake, clock, sleeps, sleep }
  }

  const input = {
    ...BASE_INPUT,
    fingerprint: 'v1:load',
    beforeRetry: 'TRUNCATE TABLE t',
    log: () => {},
    now: FIXED_NOW,
  }
  const iso = (ms: number) => new Date(ms).toISOString().replace('Z', '')
  // The record's start minus the hour that only lets query_log prune.
  const RECORD_BOUND = '2026-05-26T09:00:00.000Z'
  // The check, then 5 rechecks while query_log is flushed.
  const NO_ENTRY_CHECKS = Array.from({ length: 6 }, () => ({ status: 'unknown' as const }))
  const killedBeforeSubmit = (db: ClickHouseExecutor) =>
    ({
      ...db,
      submit: () => {
        throw new Error('killed')
      },
    }) as unknown as ClickHouseExecutor
  const outcomeUnknown = (queryId: string, reason: string) =>
    `Async migration step load_table_data (statement 1 of m.sql, query_id ${queryId}): the journal records an attempt of it and no replica runs it, but chkit cannot tell whether it finished: ${reason}. Nothing was submitted and no before-retry SQL ran. Check in ClickHouse whether the statement's rows reached its target. Then record what you found: chkit migrate --apply --mark-applied m.sql if it applied all of its writes, or chkit migrate --apply --mark-not-applied m.sql once nothing it applied is left (its before-retry SQL runs before it is submitted again), and apply again; the statements recorded as completed do not run again. Or reconcile every statement of m.sql that already ran and run chkit migrate --apply --abandon m.sql, which runs the migration again from statement 1.`
  const NO_ENTRY_REASON =
    'system.query_log has no entry for its query id (query logging is off for the user, query_log is flushed later than chkit waits, or the run stopped before it submitted the statement)'
  const UNVERIFIED_REASON =
    'the journal records it as failed, but not from a rejection the server recorded before it started (an earlier chkit release recorded it, it failed while it ran, or a run lost its submit response), so some of its writes may have been applied'
  const WHILE_PROCESSING_REASON =
    'the server reports it failed while it ran (ExceptionWhileProcessing), and a statement that fails while it runs can leave some of its writes applied (parts of an INSERT ... SELECT, a DDL that ran on some hosts)'
  const UNFENCED_REASON =
    "an earlier chkit release recorded it, or the journal could not store the record's fence (it has no operation_fingerprints column), so its query id may name earlier attempts too"

  test('a re-run after the poll budget ran out finds the finished attempt and neither compensates nor resubmits', async () => {
    const { store, writes } = createFakeJournalStore(null)
    const first = createFakeExecutor(
      [
        { status: 'unknown' },
        { status: 'running', writtenRows: 9, writtenBytes: 72 },
        ...Array.from({ length: 21 + 6 }, () => ({ status: 'unknown' as const })),
      ],
      { failSubmit: () => new Error('error code: 524') },
    )
    await expect(
      applyAsyncStatement({ ...input, db: first.db, journalStore: store, sleep: NO_SLEEP }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown' })
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started'])
    const queryId = submittedQueryId(first.submitCalls)
    expect(writes[1]?.operations[0]).toMatchObject({ queryId, startedAt: iso(SERVER_NOW_MS), lastError: ATTEMPT_RECORD_MARKER, attemptFenced: true })

    const second = createFakeExecutor([{ status: 'finished', writtenRows: 16, writtenBytes: 128, durationMs: 8000 }])
    const lines: string[] = []
    const result = await applyAsyncStatement({
      ...input,
      db: second.db,
      journalStore: store,
      sleep: NO_SLEEP,
      log: (line) => lines.push(line),
    })

    expect(result.kind).toBe('completed')
    expect(second.commandCalls).toEqual([])
    expect(second.submitCalls).toEqual([])
    expect(second.statusCalls).toEqual([{ queryId, afterTime: RETRY_BOUND, everyReplica: true }])
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started', 'completed'])
    expect(writes[2]?.operations[0]).toMatchObject({
      queryId,
      startedAt: iso(SERVER_NOW_MS),
      fingerprint: 'v1:load',
      lastError: '',
    })
    expect(lines).toEqual([
      `  load_table_data: previous attempt of query_id=${queryId} finished on the server — written=16 rows (128 B) in 8s, recording it as completed`,
    ])
  })

  test('a started attempt the server rejected before it started is journaled failed, then compensated and resubmitted', async () => {
    const fake = clockedExecutor([
      { status: 'failed', error: 'Code: 60. DB::Exception: Unknown table\nstack', beforeStart: true },
      { status: 'finished', writtenRows: 16, durationMs: 8000 },
    ])
    const { store, writes } = createFakeJournalStore(startedRecord())
    const lines: string[] = []

    const result = await applyAsyncStatement({
      ...input,
      db: fake.db,
      journalStore: store,
      sleep: fake.sleep,
      log: (line) => lines.push(line),
    })

    expect(result.kind).toBe('completed')
    expect(fake.statusCalls[0]).toEqual({ queryId: OWN_ID, afterTime: RECORD_BOUND, everyReplica: true })
    expect(fake.commandCalls).toEqual([{ sql: 'TRUNCATE TABLE t' }])
    const retryId = submittedQueryId(fake.submitCalls)
    expect(retryId).not.toBe(OWN_ID)
    expect(fake.submitCalls).toEqual([{ sql: input.sql, queryId: retryId }])
    expect(lines[0]).toBe(
      `  load_table_data: previous attempt of query_id=${OWN_ID} is no longer running (status=failed: Code: 60. DB::Exception: Unknown table) — running before-retry then resubmitting as query_id=${retryId}`,
    )
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['failed', 'started', 'started', 'completed'])
    expect(writes[0]?.operations[0]).toMatchObject({ lastError: 'Code: 60. DB::Exception: Unknown table\nstack', attemptFenced: true })
  })

  // A killed ALTER ... UPDATE logs an ExceptionBeforeStart while its mutation still completes.
  test('a started ALTER the server rejected before it started stops the re-run with async_outcome_unknown', async () => {
    const fake = clockedExecutor([
      { status: 'failed', error: 'Code: 394. DB::Exception: Query was cancelled', beforeStart: true },
    ])
    const { store, writes } = createFakeJournalStore(startedRecord())

    await expect(
      applyAsyncStatement({ ...input, sql: 'ALTER TABLE t UPDATE v = v + 100 WHERE 1', db: fake.db, journalStore: store, sleep: fake.sleep }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: expect.stringContaining('rejected before it started (ExceptionBeforeStart)') })
    expect(fake.commandCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    expect(writes).toEqual([])
  })

  // An ExceptionWhileProcessing can leave rows applied.
  test('a started attempt that failed while it ran stops with async_outcome_unknown', async () => {
    const fake = clockedExecutor([{ status: 'failed', error: 'Code: 241. DB::Exception: Memory limit exceeded' }])
    const { store, writes } = createFakeJournalStore(startedRecord())

    await expect(
      applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: fake.sleep }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: outcomeUnknown(OWN_ID, WHILE_PROCESSING_REASON) })
    expect(fake.commandCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
    expect(writes).toEqual([])
  })

  for (const beforeRetry of ['TRUNCATE TABLE t', null]) {
    test(`a fenced started attempt without a query_log entry stops with async_outcome_unknown (before-retry: ${beforeRetry ?? 'none'})`, async () => {
      const fake = clockedExecutor(NO_ENTRY_CHECKS)
      const { store, writes } = createFakeJournalStore(startedRecord())

      const run = applyAsyncStatement({ ...input, beforeRetry, db: fake.db, journalStore: store, sleep: fake.sleep })

      await expect(run).rejects.toMatchObject({ code: 'async_outcome_unknown', message: outcomeUnknown(OWN_ID, NO_ENTRY_REASON) })
      expect(fake.statusCalls).toEqual(
        Array.from({ length: 6 }, () => ({ queryId: OWN_ID, afterTime: RECORD_BOUND, everyReplica: true })),
      )
      expect(fake.sleeps).toEqual([2_000, 2_000, 2_000, 2_000, 2_000])
      expect(fake.commandCalls).toEqual([])
      expect(fake.submitCalls).toEqual([])
      expect(writes).toEqual([])
    })
  }

  test('after async_outcome_unknown, an abandon lets the next apply compensate and submit once', async () => {
    const { store } = createFakeJournalStore(startedRecord())
    await expect(
      applyAsyncStatement({ ...input, db: clockedExecutor(NO_ENTRY_CHECKS).db, journalStore: store, sleep: NO_SLEEP }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown' })
    const stopped = await store.readMigrationState(BASE_INPUT.migrationName)
    expect(stopped).not.toBeNull()
    await abandonMigrationState(stopped as MigrationRowState, { journalStore: store, now: FIXED_NOW })

    const next = clockedExecutor([{ status: 'unknown' }, { status: 'finished', writtenRows: 16, durationMs: 8000 }])
    const result = await applyAsyncStatement({ ...input, db: next.db, journalStore: store, sleep: next.sleep })

    expect(result.kind).toBe('completed')
    expect(next.statusCalls[0]).toEqual({ queryId: OWN_ID, afterTime: undefined, everyReplica: true, runningOnly: true })
    expect(next.commandCalls).toEqual([{ sql: 'TRUNCATE TABLE t' }])
    expect(next.submitCalls).toHaveLength(1)
  })

  // The attempt's QueryFinish can reach query_log after the check, and a re-run must not take it for the outcome: the rows it loaded were truncated.
  test('a re-run after a compensation that stopped the run compensates and resubmits again', async () => {
    const { store, writes } = createFakeJournalStore(startedRecord())
    // The TRUNCATE ran, but its response was lost.
    const first = clockedExecutor([{ status: 'failed', error: 'boom', beforeStart: true }])
    const lostResponse = {
      ...first.db,
      command: async () => {
        throw new Error('socket hang up')
      },
    } as unknown as ClickHouseExecutor
    await expect(
      applyAsyncStatement({ ...input, db: lostResponse, journalStore: store, sleep: first.sleep }),
    ).rejects.toThrow('socket hang up')
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['failed'])

    // query_log would now answer for the id, but a failed record is checked in system.processes only.
    const second = clockedExecutor([
      { status: 'finished', writtenRows: 16, durationMs: 8000 },
      { status: 'finished', writtenRows: 16, durationMs: 8000 },
    ])
    await applyAsyncStatement({ ...input, db: second.db, journalStore: store, sleep: second.sleep })

    expect(second.statusCalls[0]).toMatchObject({ everyReplica: true, runningOnly: true })
    expect(second.commandCalls).toEqual([{ sql: 'TRUNCATE TABLE t' }])
    expect(second.submitCalls).toHaveLength(1)
  })

  test("a re-run never takes an earlier attempt's QueryFinish for an attempt killed before its submit", async () => {
    const { store, writes } = createFakeJournalStore(null)
    const first = clockedExecutor([{ status: 'unknown' }])
    await expect(
      applyAsyncStatement({ ...input, db: killedBeforeSubmit(first.db), journalStore: store, sleep: first.sleep }),
    ).rejects.toThrow('killed')
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started'])
    const recordedId = writes[0]?.operations[0]?.queryId ?? ''
    expect(recordedId).toMatch(UUID_SHAPE)
    expect(recordedId).not.toBe(QUERY_ID)

    // query_log holds an earlier attempt's QueryFinish under the statement's earlier first id, and nothing of the recorded id.
    const rerun = clockedExecutor(NO_ENTRY_CHECKS)
    const answers = rerun.db.queryStatus.bind(rerun.db)
    const db = {
      ...rerun.db,
      async queryStatus(id: string, opts?: QueryStatusOptions): Promise<QueryStatus> {
        const answer = await answers(id, opts)
        return id === QUERY_ID ? { status: 'finished', writtenRows: 0, durationMs: 10 } : answer
      },
    } as unknown as ClickHouseExecutor
    await expect(
      applyAsyncStatement({ ...input, db, journalStore: store, sleep: rerun.sleep }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: outcomeUnknown(recordedId, NO_ENTRY_REASON) })

    expect(rerun.statusCalls.every((call) => call.queryId === recordedId)).toBe(true)
    expect(rerun.commandCalls).toEqual([])
    expect(rerun.submitCalls).toEqual([])
    expect(writes).toHaveLength(2)
  })

  // Run B, delayed after its check, deletes the rows of run A's finished retry and stops before its own submit.
  test("a re-run never takes a concurrent run's finished retry for its own compensated attempt", async () => {
    const failed = startedRecord({ status: 'failed', finishedAt: '2026-05-26 10:05:00.000', lastError: 'boom' })
    const runA = clockedExecutor([{ status: 'unknown' }, { status: 'finished', writtenRows: 16, durationMs: 8000 }])
    const journalA = createFakeJournalStore(failed)
    await applyAsyncStatement({ ...input, db: runA.db, journalStore: journalA.store, sleep: runA.sleep })
    const runAQueryId = submittedQueryId(runA.submitCalls)
    const runB = clockedExecutor([{ status: 'unknown' }])
    const journalB = createFakeJournalStore(failed)
    await expect(
      applyAsyncStatement({ ...input, db: killedBeforeSubmit(runB.db), journalStore: journalB.store, sleep: runB.sleep }),
    ).rejects.toThrow('killed')
    expect(runB.commandCalls).toEqual([{ sql: 'TRUNCATE TABLE t' }])
    const runBRecord = journalB.writes.at(-1)?.operations[0]
    expect(runBRecord?.status).toBe('started')
    expect(runBRecord?.queryId).not.toBe(runAQueryId)

    // query_log has run A's QueryFinish only.
    const rerun = clockedExecutor(NO_ENTRY_CHECKS)
    const answers = rerun.db.queryStatus.bind(rerun.db)
    const db = {
      ...rerun.db,
      async queryStatus(id: string, opts?: QueryStatusOptions): Promise<QueryStatus> {
        const answer = await answers(id, opts)
        return id === runAQueryId ? { status: 'finished', writtenRows: 16, durationMs: 8000 } : answer
      },
    } as unknown as ClickHouseExecutor
    await expect(
      applyAsyncStatement({ ...input, db, journalStore: journalB.store, sleep: rerun.sleep }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown' })

    expect(rerun.commandCalls).toEqual([])
    expect(rerun.submitCalls).toEqual([])
  })

  // An unfenced record names an id that earlier attempts may share, or one an older release may have compensated, so its QueryFinish proves nothing.
  const legacyRecords: Array<[string, MigrationRowState, { fingerprints?: boolean }]> = [
    ['a record without a marker (before #672)', startedRecord({ queryId: QUERY_ID, lastError: '', fingerprint: '', attemptFenced: undefined }), {}],
    ['a #672 record', startedRecord({ queryId: QUERY_ID, lastError: 'submitted; a retry reads its outcome from system.query_log', attemptFenced: undefined }), {}],
    ["a #701 record of a first attempt's deterministic id", startedRecord({ queryId: QUERY_ID, attemptFenced: undefined }), {}],
    ["a #701 record of a retry's random id", startedRecord({ attemptFenced: undefined }), {}],
    ['a record of this release in a journal without the fingerprint column', startedRecord({ fingerprint: '' }), { fingerprints: false }],
  ]
  for (const [label, record, journal] of legacyRecords) {
    for (const beforeRetry of ['TRUNCATE TABLE t', null]) {
      test(`${label} is checked in system.processes only and stops with async_outcome_unknown (before-retry: ${beforeRetry ?? 'none'})`, async () => {
        // query_log would answer QueryFinish for any id.
        const fake = clockedExecutor([{ status: 'finished', writtenRows: 16, durationMs: 8000 }])
        const { store, writes } = createFakeJournalStore(null, journal)
        await store.writeMigrationState(record)
        writes.length = 0
        const queryId = record.operations[0]?.queryId ?? ''

        await expect(
          applyAsyncStatement({ ...input, beforeRetry, db: fake.db, journalStore: store, sleep: fake.sleep }),
        ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: outcomeUnknown(queryId, UNFENCED_REASON) })

        expect(fake.statusCalls).toEqual([{ queryId, afterTime: undefined, everyReplica: true, runningOnly: true }])
        expect(fake.commandCalls).toEqual([])
        expect(fake.submitCalls).toEqual([])
        expect(writes).toEqual([])
      })
    }
  }

  for (const lastError of ['no longer running and no outcome in system.query_log; retried', 'error code: 524']) {
    test(`an unverified failed record (${lastError}) stops with async_outcome_unknown`, async () => {
      const fake = clockedExecutor([{ status: 'finished', writtenRows: 16, durationMs: 8000 }])
      const { store, writes } = createFakeJournalStore(startedRecord({ status: 'failed', finishedAt: '2026-05-26 10:05:00.000', lastError, attemptFenced: undefined }))

      await expect(
        applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: fake.sleep }),
      ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: outcomeUnknown(OWN_ID, UNVERIFIED_REASON) })
      expect(fake.statusCalls).toEqual([{ queryId: OWN_ID, afterTime: undefined, everyReplica: true, runningOnly: true }])
      expect(fake.commandCalls).toEqual([])
      expect(fake.submitCalls).toEqual([])
      expect(writes).toEqual([])
    })
  }

  // The INSERT committed, and the first polls run before query_log has its QueryFinish.
  test('a lost submit response is no failure: the polls find the committed attempt', async () => {
    const fake = clockedExecutor(
      [
        { status: 'unknown' },
        { status: 'unknown' },
        { status: 'unknown' },
        { status: 'finished', writtenRows: 16, durationMs: 8000 },
      ],
      { failSubmit: () => new Error('HTTP 524 after commit') },
    )
    const { store, writes } = createFakeJournalStore(null)

    const result = await applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: fake.sleep })

    expect(result.kind).toBe('completed')
    expect(fake.submitCalls).toHaveLength(1)
    expect(fake.commandCalls).toEqual([])
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started', 'completed'])
  })

  test('an attempt the journal stores without its fence is not submitted', async () => {
    const fake = clockedExecutor([{ status: 'unknown' }])
    const { store } = createFakeJournalStore(null, { fingerprints: false })

    await expect(
      applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: fake.sleep }),
    ).rejects.toMatchObject({
      code: 'async_attempt_unfenced',
      message: expect.stringContaining('ADD COLUMN IF NOT EXISTS operation_fingerprints Array(String)'),
    })
    expect(fake.submitCalls).toEqual([])
  })

  test('an attempt whose read-back lags stays prepared, and the next run submits it once', async () => {
    const first = clockedExecutor([{ status: 'unknown' }])
    const { store, writes } = createFakeJournalStore(null)
    const read = store.readStoredOperation.bind(store)
    store.readStoredOperation = async () => undefined
    await expect(
      applyAsyncStatement({ ...input, db: first.db, journalStore: store, sleep: first.sleep }),
    ).rejects.toThrow(/an attempt that was never sent runs again/)
    expect(first.submitCalls).toEqual([])
    expect(writes.map((state) => state.operations[0]?.lastError)).toEqual([PREPARED_RECORD_MARKER])
    const preparedId = writes[0]?.operations[0]?.queryId

    store.readStoredOperation = read
    const second = clockedExecutor([...NO_ENTRY_CHECKS, { status: 'finished', writtenRows: 16, durationMs: 8000 }])
    const result = await applyAsyncStatement({ ...input, db: second.db, journalStore: store, sleep: second.sleep })

    expect(result.kind).toBe('completed')
    expect(second.statusCalls.slice(0, 6).every((call) => call.queryId === preparedId && call.everyReplica === true)).toBe(true)
    expect(second.submitCalls).toHaveLength(1)
    expect(second.submitCalls[0]?.queryId).not.toBe(preparedId)
    expect(second.commandCalls).toEqual([])
  })

  test('a submit that never reached the server is submitted again by the next run', async () => {
    const first = clockedExecutor([{ status: 'unknown' }], {
      failSubmit: () => new SubmitNotSentError('Could not connect to ClickHouse at http://chkit.invalid:8123 (host not found)'),
    })
    const { store } = createFakeJournalStore(null)
    await expect(
      applyAsyncStatement({ ...input, db: first.db, journalStore: store, sleep: first.sleep }),
    ).rejects.toThrow(/was not sent: the submit request never reached ClickHouse/)
    const notSentId = first.submitCalls[0]?.queryId

    const second = clockedExecutor([...NO_ENTRY_CHECKS, { status: 'finished', writtenRows: 16, durationMs: 8000 }])
    const result = await applyAsyncStatement({ ...input, db: second.db, journalStore: store, sleep: second.sleep })

    expect(result.kind).toBe('completed')
    expect(second.statusCalls.slice(0, 6).every((call) => call.queryId === notSentId && call.everyReplica === true)).toBe(true)
    expect(second.submitCalls).toHaveLength(1)
    expect(second.submitCalls[0]?.queryId).not.toBe(notSentId)
    expect(second.commandCalls).toEqual([])
  })

  const preparedRecord = () => startedRecord({ lastError: PREPARED_RECORD_MARKER })
  const STALE_PREPARED_REASON =
    'the journal records it as prepared, not sent, but chkit cannot read every copy of the journal to rule out a newer record of it (one that may have been sent)'

  test('a prepared attempt whose journal copies cannot all be read stops with async_outcome_unknown', async () => {
    const { store, writes } = createFakeJournalStore(preparedRecord(), { everyCopy: false })
    const fake = clockedExecutor([...NO_ENTRY_CHECKS])

    await expect(
      applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: fake.sleep }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: outcomeUnknown(OWN_ID, STALE_PREPARED_REASON) })
    expect(fake.submitCalls).toEqual([])
    expect(fake.commandCalls).toEqual([])
    expect(writes).toEqual([])
  })

  test('a prepared attempt that a fresh read finds sent stops with async_outcome_unknown', async () => {
    const { store, writes } = createFakeJournalStore(preparedRecord())
    // The fresh read of every copy returns the newer, sent record.
    store.readStoredOperation = async () => startedRecord().operations[0]
    const fake = clockedExecutor([...NO_ENTRY_CHECKS])

    await expect(
      applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: fake.sleep }),
    ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: outcomeUnknown(OWN_ID, STALE_PREPARED_REASON) })
    expect(fake.submitCalls).toEqual([])
    expect(fake.commandCalls).toEqual([])
    expect(writes).toEqual([])
  })

  test('a read-back that fails is tried again', async () => {
    const fake = clockedExecutor([{ status: 'unknown' }, { status: 'finished', writtenRows: 1, durationMs: 10 }])
    const { store } = createFakeJournalStore(null)
    const read = store.readStoredOperation.bind(store)
    let failures = 2
    store.readStoredOperation = async (name, index) => {
      if (failures > 0) {
        failures -= 1
        throw new Error('HTTP 502: bad gateway')
      }
      return await read(name, index)
    }

    const result = await applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: fake.sleep })

    expect(result.kind).toBe('completed')
    expect(fake.submitCalls).toHaveLength(1)
  })

  test('an attempt whose second read-back fails goes back to prepared and is not submitted', async () => {
    const fake = clockedExecutor([{ status: 'unknown' }])
    const { store, writes } = createFakeJournalStore(null)
    const read = store.readStoredOperation.bind(store)
    store.readStoredOperation = async (name, index) => {
      const op = await read(name, index)
      return op?.lastError === ATTEMPT_RECORD_MARKER ? undefined : op
    }

    await expect(
      applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: fake.sleep }),
    ).rejects.toThrow(/was not submitted/)
    expect(fake.submitCalls).toEqual([])
    expect(writes.map((state) => state.operations[0]?.lastError)).toEqual([PREPARED_RECORD_MARKER, ATTEMPT_RECORD_MARKER, PREPARED_RECORD_MARKER])
  })

  // The process's own last write is not the server's record.
  test('an attempt only this process remembers writing is not submitted', async () => {
    const fake = clockedExecutor([{ status: 'unknown' }])
    const { store } = createFakeJournalStore(null)
    store.readStoredOperation = async () => undefined

    await expect(
      applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: fake.sleep }),
    ).rejects.toThrow(/the journal did not return the attempt's record, so it was not submitted/)
    expect(fake.submitCalls).toEqual([])
    expect(fake.sleeps).toEqual([1_000, 1_000, 1_000, 1_000])
  })

  test('a started attempt that a recheck finds running is attached to', async () => {
    const fake = clockedExecutor([
      { status: 'unknown' },
      { status: 'running', writtenRows: 5, elapsedMs: 1_000 },
      { status: 'finished', writtenRows: 16, durationMs: 8000 },
    ])
    const { store } = createFakeJournalStore(startedRecord())

    const result = await applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: fake.sleep })

    expect(result.kind).toBe('completed')
    expect(fake.commandCalls).toEqual([])
    expect(fake.submitCalls).toEqual([])
  })

  // A failed attempt has its outcome, a sync record never ran under this id, and an attempt of other SQL did not run this statement.
  const notRead: Array<[string, MigrationRowState]> = [
    ['a failed attempt', startedRecord({ status: 'failed', finishedAt: '2026-05-26 10:05:00.000', lastError: 'boom' })],
    ['a started record without a query id', startedRecord({ queryId: '' })],
  ]
  for (const [label, state] of notRead) {
    test(`${label} is checked in system.processes only`, async () => {
      const fake = clockedExecutor([
        { status: 'finished', writtenRows: 16, durationMs: 8000 },
        { status: 'finished', writtenRows: 16, durationMs: 8000 },
      ])
      const { store } = createFakeJournalStore(state)

      await applyAsyncStatement({ ...input, beforeRetry: null, db: fake.db, journalStore: store, sleep: fake.sleep })

      expect(fake.statusCalls[0]).toMatchObject({ afterTime: undefined, everyReplica: true, runningOnly: true })
      expect(fake.submitCalls).toHaveLength(1)
    })
  }

  test('an attach leaves the fenced record as it is, and a re-run after a killed attach records its QueryFinish', async () => {
    const { store, writes } = createFakeJournalStore(startedRecord())
    const first = createFakeExecutor([
      { status: 'running', writtenRows: 5 },
      ...Array.from({ length: 21 }, () => new Error('HTTP 502: bad gateway')),
    ])
    await expect(
      applyAsyncStatement({ ...input, beforeRetry: null, db: first.db, journalStore: store, sleep: NO_SLEEP }),
    ).rejects.toThrow(/polling failed 21×/)
    expect(writes).toEqual([])
    expect(first.statusCalls.slice(1).every((call) => call.queryId === OWN_ID && call.afterTime === RECORD_BOUND)).toBe(true)

    const second = createFakeExecutor([{ status: 'finished', writtenRows: 16, durationMs: 8000 }])
    const result = await applyAsyncStatement({
      ...input,
      beforeRetry: null,
      db: second.db,
      journalStore: store,
      sleep: NO_SLEEP,
    })

    expect(result.kind).toBe('completed')
    expect(second.statusCalls).toEqual([{ queryId: OWN_ID, afterTime: RECORD_BOUND, everyReplica: true }])
    expect(second.submitCalls).toEqual([])
  })

  test('a user that cannot read system.query_log is told which grant it lacks', async () => {
    const { db, submitCalls, commandCalls } = createFakeExecutor([
      new Error(
        "Code: 497. DB::Exception: default: Not enough privileges. To execute this query, it's necessary to have the grant SELECT(type, query_id) ON system.query_log. (ACCESS_DENIED)",
      ),
    ])
    const { store, writes } = createFakeJournalStore(startedRecord())

    const run = applyAsyncStatement({ ...input, db, journalStore: store, sleep: NO_SLEEP })

    await expect(run).rejects.toThrow(
      /the ClickHouse user cannot read system\.query_log, which tells whether the previous attempt finished \(Code: 497\..*\)\. Nothing was resubmitted and no before-retry SQL ran\. Grant SELECT ON system\.query_log to the user; until then a re-run of `chkit migrate --apply` stops here too\./,
    )
    await expect(run).rejects.toMatchObject({ code: 'async_outcome_unknown' })
    expect(submitCalls).toEqual([])
    expect(commandCalls).toEqual([])
    expect(writes).toEqual([])
  })

  for (const [startedAt, label] of [
    ['2026-05-26T10:00:00.000Z', 'Z'],
    ['2026-05-26T12:00:00.000+02:00', '+02:00'],
  ] as const) {
    test(`a started record with a start time zoned ${label} is read with that zone`, async () => {
      const { db, statusCalls } = createFakeExecutor([{ status: 'finished', writtenRows: 16, durationMs: 8000 }])
      const { store } = createFakeJournalStore(startedRecord({ startedAt }))

      await applyAsyncStatement({ ...input, db, journalStore: store, sleep: NO_SLEEP })

      expect(statusCalls[0]?.afterTime).toBe(RECORD_BOUND)
    })
  }

  test('a re-run before query_log has the finished attempt waits for it instead of resubmitting', async () => {
    const { store, writes } = createFakeJournalStore(null)
    const first = createFakeExecutor([
      { status: 'unknown' },
      { status: 'running', writtenRows: 9, writtenBytes: 72 },
      ...Array.from({ length: 21 }, () => new Error('HTTP 502: bad gateway')),
    ])
    await expect(
      applyAsyncStatement({ ...input, db: first.db, journalStore: store, sleep: NO_SLEEP }),
    ).rejects.toThrow(/polling failed 21×/)

    const second = clockedExecutor([
      { status: 'unknown' },
      { status: 'unknown' },
      { status: 'finished', writtenRows: 16, writtenBytes: 128, durationMs: 8000 },
    ])
    const result = await applyAsyncStatement({ ...input, db: second.db, journalStore: store, sleep: second.sleep })

    expect(result.kind).toBe('completed')
    expect(second.commandCalls).toEqual([])
    expect(second.submitCalls).toEqual([])
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started', 'completed'])
  })

  // The replica that ran it is 3 s behind the one that gave its recorded start.
  test('a re-run finds the QueryFinish of a retried attempt that ran on a replica 3 s behind', async () => {
    const { store, writes } = createFakeJournalStore(
      startedRecord({ status: 'failed', finishedAt: '2026-05-26 10:05:00.000', lastError: 'boom' }),
    )
    const first = clockedExecutor([
      { status: 'unknown' },
      ...Array.from({ length: 21 }, () => new Error('HTTP 502: bad gateway')),
    ])
    await expect(
      applyAsyncStatement({ ...input, db: first.db, journalStore: store, sleep: first.sleep }),
    ).rejects.toThrow(/polling failed 21×/)
    const retried = writes.at(-1)?.operations[0]
    expect(retried?.status).toBe('started')
    const retriedQueryId = retried?.queryId ?? ''
    const entryStartMs = Date.parse(`${retried?.startedAt}Z`) - 3_000

    const submitCalls: string[] = []
    const clock = { ms: SERVER_NOW_MS + 60_000 }
    const db = {
      async query() {
        return [{ now_ms: String(clock.ms), database: SERVER_DATABASE }]
      },
      async queryStatus(id: string, opts?: QueryStatusOptions): Promise<QueryStatus> {
        // A resubmission's own load finishes at once.
        if (submitCalls.length > 0) return { status: 'finished', writtenRows: 16, durationMs: 1 }
        if (opts?.runningOnly || id !== retriedQueryId) return { status: 'unknown' }
        const afterSec = Math.floor(Date.parse(opts?.afterTime ?? '1970-01-01T00:00:00Z') / 1000)
        return Math.floor(entryStartMs / 1000) >= afterSec
          ? { status: 'finished', writtenRows: 16, durationMs: 8000 }
          : { status: 'unknown' }
      },
      async command() {},
      async submit(sql: string) {
        submitCalls.push(sql)
        return retriedQueryId
      },
    } as unknown as ClickHouseExecutor
    const result = await applyAsyncStatement({
      ...input,
      db,
      journalStore: store,
      sleep: async (ms) => {
        clock.ms += ms
      },
    })

    expect(submitCalls).toEqual([])
    expect(result.kind).toBe('completed')
    expect(writes.at(-1)?.operations[0]).toMatchObject({ status: 'completed', queryId: retriedQueryId })
  })

  test("a first attempt's polls ignore an earlier attempt of the deterministic id however long the journal writes take", async () => {
    const clock = { ms: SERVER_NOW_MS }
    const polled: string[] = []
    const db = {
      async query() {
        return [{ now_ms: String(clock.ms), database: SERVER_DATABASE }]
      },
      async queryStatus(id: string, opts?: QueryStatusOptions): Promise<QueryStatus> {
        if (opts?.runningOnly) return { status: 'unknown' }
        polled.push(id)
        return id === QUERY_ID ? { status: 'finished', writtenRows: 2, durationMs: 10 } : { status: 'failed', error: 'Code: 60. UNKNOWN_TABLE', beforeStart: true }
      },
      async command() {},
      async submit() {
        throw new Error('Code: 60. UNKNOWN_TABLE')
      },
    } as unknown as ClickHouseExecutor
    const { store, writes } = createFakeJournalStore(null)
    const write = store.writeMigrationState.bind(store)
    store.writeMigrationState = async (state) => {
      clock.ms += 6_000
      await write(state)
    }
    const read = store.readMigrationState.bind(store)
    store.readMigrationState = async (name) => {
      clock.ms += 6_000
      return await read(name)
    }

    await expect(
      applyAsyncStatement({ ...input, beforeRetry: null, db, journalStore: store, sleep: NO_SLEEP }),
    ).rejects.toThrow(/UNKNOWN_TABLE/)
    expect(writes.map((state) => state.operations[0]?.status)).toEqual(['started', 'started', 'failed'])
    expect(polled.length > 0).toBe(true)
    expect(polled).not.toContain(QUERY_ID)
  })

  test('an attempt the journal does not return after its started write is not submitted', async () => {
    const fake = createFakeExecutor([{ status: 'unknown' }])
    const { store } = createFakeJournalStore(null)
    store.writeMigrationState = async () => {}

    await expect(
      applyAsyncStatement({ ...input, db: fake.db, journalStore: store, sleep: NO_SLEEP }),
    ).rejects.toThrow(/the journal did not return the attempt's record, so it was not submitted/)
    expect(fake.submitCalls).toEqual([])
  })
})

// Behind a load balancer, one server answering for a non-replicated journal may not be the only one.
describe('applyAsyncStatement recovery through the journal store', () => {
  const UUID_A = '2dea4dea-c7d6-439c-b8ef-5eaa1d275f14'
  const operations = JSON.stringify([{ operation_index: 0, operation_key: BASE_INPUT.operationKey, operation_type: BASE_INPUT.operationType, query_id: 'prepared-id', status: 'started', started_at: '2026-05-26 10:00:00.000', finished_at: null, last_error: PREPARED_RECORD_MARKER }])
  const copy = { replica: UUID_A, members: JSON.stringify([UUID_A]), present: '1', applied_at: '2026-05-26 10:00:00.000', operations, operation_fingerprints: '[]' }

  for (const [label, everyCopy, cluster] of [
    ['one server answering twice', () => [copy, copy], 'c'],
    ['a server added since that cannot be reached', () => {
      throw new Error('Code: 279. ALL_CONNECTION_TRIES_FAILED')
    }, 'c'],
    ['one server answering without a declared cluster', () => [copy], undefined],
  ] as const) {
    test(`${label}: nothing is submitted`, async () => {
      const submits: string[] = []
      const db = {
        async command() {},
        async query<T>(sql: string): Promise<T[]> {
          if (sql.includes('SELECT engine FROM system.tables')) return [{ engine: 'ReplacingMergeTree' }] as T[]
          if (sql.includes('now_ms')) return [{ now_ms: String(SERVER_NOW_MS), database: SERVER_DATABASE }] as T[]
          if (sql.includes('currentDatabase() AS database')) return [{ database: SERVER_DATABASE }] as T[]
          if (sql.includes('view(')) return (everyCopy as () => T[])()
          if (sql.includes('FINAL WHERE')) {
            return [{ name: BASE_INPUT.migrationName, applied_at: '2026-05-26 10:00:00.000', checksum: BASE_INPUT.migrationChecksum, chkit_version: '', migration_completed: 'false', operations }] as T[]
          }
          return []
        },
        async queryStatus() { return { status: 'unknown' } },
        async submit(sql: string) { submits.push(sql); return 'x' },
      } as unknown as ClickHouseExecutor

      await expect(
        applyAsyncStatement({ ...BASE_INPUT, db, journalStore: createJournalStore(db, cluster), log: () => {}, sleep: NO_SLEEP, now: FIXED_NOW }),
      ).rejects.toMatchObject({ code: 'async_outcome_unknown', message: expect.stringContaining('query_id prepared-id') })
      expect(submits).toEqual([])
    })
  }
})

describe('async initial loads', () => {
  const load = {
    ...BASE_INPUT, operationType: 'create_table', operationKey: 'table:app.copy',
    sql: 'CREATE TABLE IF NOT EXISTS app.copy (id UInt64) ENGINE = Memory AS SELECT 1 AS id',
    beforeRetry: 'RENAME TABLE app.copy TO app.partial', log: () => {}, now: FIXED_NOW,
  }
  const prior = (status: OperationState['status']) => freshStateWith({
    operationIndex: 0, operationKey: load.operationKey, operationType: load.operationType,
    status, queryId: QUERY_ID, startedAt: '2026-05-26 10:00:00.000',
    finishedAt: status === 'started' ? null : '2026-05-26 10:05:00.000',
    lastError: status === 'started' ? ATTEMPT_RECORD_MARKER : '', attemptFenced: true,
  })

  test.each(['first', 'failed'])('checks absence after any compensation before a %s submission', async (attempt) => {
    const { db, sleep, commandCalls, submitCalls } = createFakeExecutor([{ status: 'unknown' }])
    const { store, writes } = createFakeJournalStore(attempt === 'first' ? null : prior('failed'))
    const query = db.query.bind(db)
    const calls: string[] = []
    db.query = async <T>(sql: string) => {
      if (!sql.startsWith('EXISTS TABLE')) return query<T>(sql)
      calls.push(...commandCalls.map((c) => c.sql), sql)
      return [{ result: 1 }] as T[]
    }
    await expect(applyAsyncStatement({ ...load, db, journalStore: store, sleep })).rejects.toThrow('preserve the table')
    expect(calls).toEqual([...(attempt === 'first' ? [] : [load.beforeRetry]), 'EXISTS TABLE app.copy'])
    expect(submitCalls).toEqual([])
    expect(writes).toEqual([])
  })

  test.each(['started', 'completed'] as const)('leaves a %s load alone', async (status) => {
    const { db, sleep, commandCalls, submitCalls, events } = createFakeExecutor([
      { status: 'running', writtenRows: 1 }, { status: 'finished', writtenRows: 1, durationMs: 100 },
    ])
    const { store } = createFakeJournalStore(prior(status))
    const result = await applyAsyncStatement({ ...load, db, journalStore: store, sleep })
    expect(result.kind).toBe(status === 'started' ? 'completed' : 'skipped')
    expect(events.some((event) => event.includes('EXISTS TABLE'))).toBe(false)
    expect(commandCalls).toEqual([])
    expect(submitCalls).toEqual([])
  })
})

test.each(['early', 'collision', 'metadata', 'superseded'])('async view retry without a declared cluster: %s', async (fault) => {
  const { db, sleep, commandCalls, submitCalls } = createFakeExecutor([
    { status: 'unknown' }, { status: 'unknown' }, { status: 'unknown' },
    { status: 'finished', writtenRows: 0, durationMs: 1 },
  ])
  const { store, writes } = createFakeJournalStore(null, { everyCopy: false })
  const query = db.query.bind(db)
  let failing = true
  db.query = async <T>(sql: string) => {
    if (sql.startsWith('EXISTS TABLE')) return [{ result: 1 }] as T[]
    if (!sql.startsWith('SELECT engine FROM system.tables')) return query<T>(sql)
    const state = writes.at(-1)
    const current = state?.operations[0]
    if (failing && (fault === 'early' || current)) {
      if (fault === 'metadata') throw new Error('read failed')
      if (fault === 'superseded' && state && current) {
        await store.writeMigrationState({ ...state, operations: [{ ...current, queryId: 'another attempt' }] })
      }
      return [{ engine: 'MergeTree' }] as T[]
    }
    return [{ engine: 'View' }] as T[]
  }
  const apply = () => applyAsyncStatement({
    ...BASE_INPUT, db, journalStore: store, sleep, log: () => {}, now: FIXED_NOW,
    operationType: 'create_view', operationKey: 'view:app.v',
    sql: 'CREATE OR REPLACE VIEW app.v AS SELECT 1', beforeRetry: 'INSERT INTO tracker VALUES (1)',
  })
  if (fault === 'superseded') {
    await expect(apply()).rejects.toThrow('no longer identifies this attempt')
    expect(writes.at(-1)?.operations[0]?.queryId).toBe('another attempt')
    return
  }
  for (let i = 0; i < 2; i++) {
    await expect(apply()).rejects.toThrow(fault === 'metadata' ? 'read failed' : 'MergeTree')
    expect(await store.readStoredOperation('m.sql', 0)).toBeUndefined()
  }
  if (fault === 'early') expect(writes).toEqual([])
  expect(submitCalls).toEqual([])
  failing = false
  expect((await apply()).kind).toBe('completed')
  expect(submitCalls).toHaveLength(1)
  expect(commandCalls).toEqual([])
})
