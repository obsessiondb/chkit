import { setTimeout as sleep } from 'node:timers/promises'

import {
  allReplicas,
  isUnknownDatabaseError,
  resolveReplicaFanoutOrThrow,
  STRICT_CONTROL_SETTINGS,
  waitForColumn,
  waitForTable,
  type ClickHouseExecutor,
  type ReplicaFanout,
} from '@chkit/clickhouse'
import { onClusterClause, quoteIdentifier } from '@chkit/core'
import pRetry from 'p-retry'

import { createTableElementNames } from './create-table-columns.js'
import type { MigrationJournal, MigrationJournalEntry } from './migration-store.js'
import { CLI_VERSION } from './version.js'
import { debug } from './debug.js'

export type OperationStatus = 'started' | 'completed' | 'failed'

export interface OperationState {
  operationIndex: number
  operationKey: string
  operationType: string
  queryId: string
  status: OperationStatus
  startedAt: string
  finishedAt: string | null
  lastError: string
  /** Empty when an older chkit wrote the row, or the journal has no column for it. */
  fingerprint: string
  /** The query id names only this attempt and was recorded before its submit. On a failed record: the server recorded the failure. Never stored on a completed record. */
  attemptFenced?: boolean
}

/** Makes an earlier release stop with statement_split_changed instead of running before-retry SQL without recording the attempt failed first. */
const FENCED_FINGERPRINT_PREFIX = 'fenced-attempt;'

function storedFingerprint(op: OperationState): string {
  return op.status !== 'completed' && op.attemptFenced === true ? `${FENCED_FINGERPRINT_PREFIX}${op.fingerprint}` : op.fingerprint
}

function readStoredFingerprint(stored: string): Pick<OperationState, 'fingerprint' | 'attemptFenced'> {
  return stored.startsWith(FENCED_FINGERPRINT_PREFIX)
    ? { fingerprint: stored.slice(FENCED_FINGERPRINT_PREFIX.length), attemptFenced: true }
    : { fingerprint: stored }
}

export function operationAsStored(op: OperationState, fingerprints: boolean): OperationState {
  const { attemptFenced: _attemptFenced, ...rest } = op
  return fingerprints ? { ...rest, ...readStoredFingerprint(storedFingerprint(op)) } : rest
}

export interface MigrationRowState {
  name: string
  appliedAt: string
  checksum: string
  chkitVersion: string
  migrationCompleted: boolean
  operations: OperationState[]
}

export interface JournalStore {
  readJournal(): Promise<MigrationJournal>
  readMigrationState(migrationName: string): Promise<MigrationRowState | null>
  /** As the journal's server returns it, without this process's last write: what an async submit requires. */
  readStoredOperation(migrationName: string, statementIndex: number): Promise<OperationState | undefined>
  /** Also true when this run will add the operation_fingerprints column. */
  storesAttemptFences(): Promise<boolean>
  /** `covered` is false when the read cannot be shown to cover every copy of the journal. */
  readOperationOnEveryCopy(migrationName: string, statementIndex: number): Promise<EveryCopyRead>
  writeMigrationState(state: MigrationRowState): Promise<void>
  appendEntry(entry: MigrationJournalEntry): Promise<void>
  /** Creates the journal if missing; null while the database does not exist. */
  lockTarget(): Promise<{ database: string; journalTable: string; fanout: ReplicaFanout | undefined } | null>
  readonly databaseMissing: boolean
}

const DEFAULT_JOURNAL_TABLE = '_chkit_migrations'

export function resolveJournalTableName(): string {
  const candidate = process.env.CHKIT_JOURNAL_TABLE?.trim()
  if (!candidate) return DEFAULT_JOURNAL_TABLE
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate)) {
    throw new Error(
      `Invalid CHKIT_JOURNAL_TABLE "${candidate}". Expected unquoted identifier matching [A-Za-z_][A-Za-z0-9_]*`
    )
  }
  return candidate
}

export type EveryCopyRead = { covered: false } | { covered: true; op: OperationState | undefined }

export interface CopyRow extends Record<string, unknown> {
  replica: string
  members: string
  present: number | string
  applied_at: string
  operations: string
  operation_fingerprints: string
}

interface MigrationRow extends Record<string, unknown> {
  name: string
  applied_at: string
  checksum: string
  chkit_version: string
  migration_completed?: boolean | number | string
  operations?: string | OperationTupleRow[]
  operation_fingerprints?: string | string[]
}

interface OperationTupleRow {
  operation_index: number | string
  operation_key: string
  operation_type: string
  query_id: string
  status: string
  started_at: string
  finished_at: string | null
  last_error: string
}

const OPERATIONS_TUPLE_TYPE =
  'Array(Tuple(operation_index Int32, operation_key String, operation_type String, query_id String, status LowCardinality(String), started_at DateTime64(3, \'UTC\'), finished_at Nullable(DateTime64(3, \'UTC\')), last_error String))'

/** toJSONString renders a DateTime64 in the user's date_time_output_format; a CAST to String always gives 'YYYY-MM-DD HH:MM:SS.mmm'. */
const OPERATIONS_READ_TYPE =
  'Array(Tuple(operation_index Int32, operation_key String, operation_type String, query_id String, status String, started_at String, finished_at Nullable(String), last_error String))'
const OPERATIONS_SELECT = `toJSONString(CAST(operations, '${OPERATIONS_READ_TYPE}'))`

/** A separate column, so the `operations` type stays the one older releases write. Rows they write get `[]` here. */
const FINGERPRINTS_COLUMN = 'operation_fingerprints'
const FINGERPRINTS_COLUMN_DEFINITION = `${FINGERPRINTS_COLUMN} Array(String) DEFAULT []`

interface ClickHouseErrorKind {
  code: string
  name: string
}

const UNKNOWN_TABLE: ClickHouseErrorKind = { code: '60', name: 'UNKNOWN_TABLE' }
const UNKNOWN_IDENTIFIER: ClickHouseErrorKind = { code: '47', name: 'UNKNOWN_IDENTIFIER' }
const READONLY: ClickHouseErrorKind = { code: '164', name: 'READONLY' }
const ACCESS_DENIED: ClickHouseErrorKind = { code: '497', name: 'ACCESS_DENIED' }

function isClickHouseError(error: unknown, kind: ClickHouseErrorKind): boolean {
  if (!(error instanceof Error)) return false
  if ('code' in error && String(error.code) === kind.code) return true
  return error.message.includes(kind.name)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fingerprintColumnWarning(journalTable: string, error: unknown): string {
  const reason = (errorText(error).split('\n')[0] ?? '').trim().replace(/\.$/, '')
  return (
    `⚠ Could not add the ${FINGERPRINTS_COLUMN} column to ${journalTable} (${reason}), so this run records no statement fingerprints: ` +
    'a later --retry or resume checks the statements it completes by position and "-- operation:" marker only, not by their SQL. ' +
    `The next migration applied by a user that can ALTER ${journalTable} adds the column.`
  )
}

const CREATE_RETRIES = 20

function isRetryableInsertRace(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message
  return message.includes('INSERT race condition') || message.includes('Please retry the INSERT')
}

function escapeSqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

function operationToTupleLiteral(op: OperationState): string {
  const parts = [
    String(op.operationIndex),
    `'${escapeSqlString(op.operationKey)}'`,
    `'${escapeSqlString(op.operationType)}'`,
    `'${escapeSqlString(op.queryId)}'`,
    `'${escapeSqlString(op.status)}'`,
    `'${escapeSqlString(op.startedAt)}'`,
    op.finishedAt === null ? 'NULL' : `'${escapeSqlString(op.finishedAt)}'`,
    `'${escapeSqlString(op.lastError)}'`,
  ]
  return `(${parts.join(',')})`
}

function operationsArrayLiteral(operations: OperationState[]): string {
  if (operations.length === 0) return '[]'
  return `[${operations.map(operationToTupleLiteral).join(',')}]`
}

function fingerprintsArrayLiteral(operations: OperationState[]): string {
  return `[${operations.map((op) => `'${escapeSqlString(storedFingerprint(op))}'`).join(',')}]`
}

function operationFromTuple(row: OperationTupleRow, fingerprint: string): OperationState {
  return {
    operationIndex: Number(row.operation_index),
    operationKey: row.operation_key,
    operationType: row.operation_type,
    queryId: row.query_id,
    status: row.status as OperationStatus,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    lastError: row.last_error,
    ...readStoredFingerprint(fingerprint),
  }
}

function parseBool(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true'
}

export function everyCopyRead(
  rows: CopyRow[],
  findOp: (operations: unknown, fingerprints: unknown) => OperationState | undefined,
): EveryCopyRead {
  if (rows.length === 0 || rows.some((row) => typeof row.replica !== 'string' || row.replica === '')) return { covered: false }
  const read = new Set(rows.map((row) => row.replica))
  // A duplicate reply (one server listed twice, or two that share a name) leaves the read uncovered.
  if (read.size !== rows.length) return { covered: false }
  const memberLists = rows.map((row) => decodeMembers(row.members))
  if (memberLists.some((list) => list === undefined)) return { covered: false }
  const members = new Set(memberLists.flatMap((list) => list ?? []))
  if (members.size === 0 || [...members].some((member) => !read.has(member))) return { covered: false }
  const newest = rows
    .filter((row) => Number(row.present) > 0)
    .reduce<CopyRow | undefined>((best, row) => (best === undefined || row.applied_at > best.applied_at ? row : best), undefined)
  return { covered: true, op: newest ? findOp(newest.operations, newest.operation_fingerprints) : undefined }
}

function decodeMembers(value: unknown): string[] | undefined {
  if (typeof value !== 'string') return undefined
  let decoded: unknown
  try {
    decoded = JSON.parse(value)
  } catch {
    return undefined
  }
  if (!Array.isArray(decoded) || decoded.some((member) => typeof member !== 'string' || member === '')) return undefined
  return decoded as string[]
}

const SERVER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function parseOperations(value: unknown, fingerprintsValue: unknown): OperationState[] {
  const decoded = parseJsonArray(value)
  const fingerprints = parseFingerprints(fingerprintsValue, decoded.length)
  return decoded.map((row, index) => operationFromTuple(row as OperationTupleRow, fingerprints[index] ?? ''))
}

function parseFingerprints(value: unknown, operationCount: number): string[] {
  const decoded = parseJsonArray(value)
  if (decoded.length !== operationCount || !decoded.every((item) => typeof item === 'string')) return []
  return decoded
}

function parseJsonArray(value: unknown): unknown[] {
  if (value == null || value === '') return []
  let decoded: unknown = value
  if (typeof value === 'string') {
    try {
      decoded = JSON.parse(value)
    } catch {
      return []
    }
  }
  return Array.isArray(decoded) ? decoded : []
}

/** ClickHouse returns `DateTime64(3, 'UTC')` without a zone. */
function rowVersion(appliedAt: string): number {
  const iso = appliedAt.trim().replace(' ', 'T')
  return Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`)
}

export function createJournalStore(executor: ClickHouseExecutor, cluster?: string, fanoutOverride?: ReplicaFanout): JournalStore {
  const db: ClickHouseExecutor = {
    ...executor,
    query<T>(sql: string, settings?: Parameters<ClickHouseExecutor['query']>[1]) {
      return executor.query<T>(sql, { ...settings, default_format: 'JSONStrings' })
    },
  }
  const journalTable = resolveJournalTableName()
  debug('journal', `journal table: ${journalTable}${process.env.CHKIT_JOURNAL_TABLE ? ' (from CHKIT_JOURNAL_TABLE)' : ''}${cluster ? ` (ON CLUSTER ${cluster})` : ''}`)
  // `{uuid}` is new for each CREATE, so a recreate never hits a dropped journal's stale Keeper entries.
  // The path has no `{shard}`, so all nodes share it and need `{shard}_{replica}` as a unique replica name.
  const onCluster = onClusterClause(cluster)
  const journalEngine = cluster
    ? "ReplicatedReplacingMergeTree('/clickhouse/tables/{uuid}/chkit_journal', '{shard}_{replica}', applied_at)"
    : 'ReplacingMergeTree(applied_at)'
  // The executor retries UNKNOWN_DATABASE without the database, so an unqualified name would create the journal in the server's default database.
  const createTableSql = (database: string) => `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(database)}.${journalTable}${onCluster} (
    name String,
    applied_at DateTime64(3, 'UTC'),
    checksum String,
    chkit_version String,
    migration_completed Bool DEFAULT true,
    operations ${OPERATIONS_TUPLE_TYPE} DEFAULT [],
    ${FINGERPRINTS_COLUMN_DEFINITION}
) ENGINE = ${journalEngine}
ORDER BY (name)
SETTINGS index_granularity = 1`

  let bootstrapped = false
  let _databaseMissing = false
  let tableMissing = false
  let replicaSyncSupported: boolean | undefined
  let fingerprintColumn = false
  let fingerprintColumnAdded = false
  let columnsUnreadable = false
  let journalDatabase: Promise<string> | undefined
  const lastWritten = new Map<string, MigrationRowState>()
  // Each write takes a newer version than any seen: ReplacingMergeTree would drop a write stamped by a clock that stalls or runs behind.
  const newestVersion = new Map<string, number>()
  function noteVersion(name: string, appliedAt: string): void {
    const version = rowVersion(appliedAt)
    if (Number.isFinite(version)) newestVersion.set(name, Math.max(newestVersion.get(name) ?? version, version))
  }

  /** Only a write creates a missing journal, so reads work for a read-only user. Even a read must upgrade a journal that predates per-operation tracking. */
  async function ensureTable(create: boolean): Promise<void> {
    if (bootstrapped || (tableMissing && !create)) return
    debug('journal', `probing journal table "${journalTable}"`)
    let probeError: unknown
    try {
      await db.query(`SELECT name, migration_completed, operations FROM ${journalTable} LIMIT 0`)
    } catch (error) {
      probeError = error
    }
    // Only the probe's own error is handled below: a failed wait must stop the run.
    if (probeError === undefined) {
      debug('journal', 'journal table exists')
      await waitForEveryReplica()
      fingerprintColumn = await detectFingerprintColumn()
      bootstrapped = true
      tableMissing = false
      return
    }
    const error = probeError
    if (isUnknownDatabaseError(error)) {
      debug('journal', 'database does not exist')
      _databaseMissing = true
      bootstrapped = true
      return
    }
    if (isClickHouseError(error, UNKNOWN_IDENTIFIER)) {
      debug('journal', 'journal table predates per-operation tracking — upgrading')
      // Every replica must have the journal before its ALTERs run.
      await waitForEveryReplica()
      await ensureSchemaUpgraded()
      fingerprintColumn = await detectFingerprintColumn()
      bootstrapped = true
      return
    }
    if (!create) {
      if (!isClickHouseError(error, UNKNOWN_TABLE)) throw error
      if (await existsOnAnotherReplica()) {
        await waitForEveryReplica()
        fingerprintColumn = await detectFingerprintColumn()
        bootstrapped = true
        return
      }
      debug('journal', 'journal table does not exist — reading it as empty')
      tableMissing = true
      return
    }
    debug('journal', 'creating journal table')
    await createJournalTable()
    await pRetry(async (attempt) => {
      await db.query(`SELECT name FROM ${journalTable} LIMIT 0`)
      debug('journal', `DDL propagation confirmed (attempt ${attempt})`)
    }, { retries: 9, minTimeout: 250, factor: 1 }).catch(() => undefined)
    await waitForEveryReplica()
    // An older release may have created it first.
    fingerprintColumn = await detectFingerprintColumn()
    bootstrapped = true
    tableMissing = false
  }

  // The probe found the database, so UNKNOWN_DATABASE here means a replica that has not applied CREATE DATABASE yet.
  async function whileDatabasePropagates<T>(what: string, run: () => Promise<T>): Promise<T> {
    try {
      return await pRetry(run, {
        retries: CREATE_RETRIES,
        minTimeout: 500,
        factor: 1,
        shouldRetry: ({ error, attemptNumber }) => {
          if (!isUnknownDatabaseError(error)) return false
          debug('journal', `database not yet on this replica — retrying to ${what} (attempt ${attemptNumber})`)
          return true
        },
      })
    } catch (error) {
      if (!isUnknownDatabaseError(error)) throw error
      // Without the server's message, which would make this error read as a missing database.
      throw new Error(
        `Cannot ${what}: its database is still missing on the replica that received the request after ${CREATE_RETRIES + 1} attempts. Re-run chkit once the database has reached every replica.`,
        { cause: error },
      )
    }
  }

  async function createJournalTable(): Promise<void> {
    await whileDatabasePropagates(`create the journal table ${journalTable}`, async () => {
      await db.command(createTableSql(await databaseName()))
    })
  }

  /** Every journal INSERT and ALTER must use this: unqualified, it could write to the server's default database. */
  async function qualifiedJournal(): Promise<string> {
    return `${quoteIdentifier(await databaseName())}.${journalTable}`
  }

  async function databaseName(): Promise<string> {
    if (!journalDatabase) {
      const read = whileDatabasePropagates(`read the database of ${journalTable}`, currentDatabase)
      journalDatabase = read
      read.catch(() => {
        if (journalDatabase === read) journalDatabase = undefined
      })
    }
    return await journalDatabase
  }

  /** A failed probe stops the run: skipping the waits could write to a replica without the journal. */
  async function replicaFanout(): Promise<ReplicaFanout | undefined> {
    if (fanoutOverride) return fanoutOverride.replicas > 1 ? fanoutOverride : undefined
    return await whileDatabasePropagates('discover the replicas of the journal', () =>
      resolveReplicaFanoutOrThrow(db, cluster),
    )
  }

  // The replica that answered the probe may not have applied another process's CREATE yet.
  async function existsOnAnotherReplica(): Promise<boolean> {
    const fanout = await replicaFanout()
    if (!fanout) return false
    const [row] = await db.query<{ replicas: number | string }>(
      `SELECT count() AS replicas FROM ${allReplicas(fanout, 'system.tables')} WHERE database = currentDatabase() AND name = '${journalTable}'`,
    )
    return Number(row?.replicas ?? 0) > 0
  }

  // Journal reads go to every replica and fail while one of them lacks the table.
  async function waitForEveryReplica(): Promise<void> {
    if (!(await replicaFanout())) return
    await waitForTable(db, await databaseName(), journalTable, { cluster })
  }

  async function currentDatabase(): Promise<string> {
    const [row] = await db.query<{ database: string }>('SELECT currentDatabase() AS database')
    return row?.database ?? 'default'
  }

  /** False only when the server says the column is missing; any other error stops the run, or recorded fingerprints would read as missing. */
  async function detectFingerprintColumn(): Promise<boolean> {
    const fanout = await replicaFanout()
    if (!fanout) {
      try {
        await db.query(`SELECT ${FINGERPRINTS_COLUMN} FROM ${journalTable} LIMIT 0`)
        return true
      } catch (error) {
        if (!isClickHouseError(error, UNKNOWN_IDENTIFIER)) throw error
        debug('journal', `journal table has no ${FINGERPRINTS_COLUMN} column`)
        return false
      }
    }
    let rows: Array<{ replicas: number | string }>
    try {
      rows = await db.query<{ replicas: number | string }>(
        `SELECT count() AS replicas FROM ${allReplicas(fanout, 'system.columns')} WHERE database = currentDatabase() AND table = '${journalTable}' AND name = '${FINGERPRINTS_COLUMN}'`,
      )
    } catch (error) {
      if (!isClickHouseError(error, ACCESS_DENIED)) throw error
      debug('journal', `cannot read system.columns — reading the journal definition from system.tables: ${errorText(error)}`)
      columnsUnreadable = true
      return await detectFingerprintColumnFromTables(fanout)
    }
    const [row] = rows
    if (Number(row?.replicas ?? 0) === 0) {
      debug('journal', `no replica has the ${FINGERPRINTS_COLUMN} column`)
      return false
    }
    await waitForColumn(db, await databaseName(), journalTable, FINGERPRINTS_COLUMN, { cluster })
    return true
  }

  /** For a user that cannot read system.columns. Probing the journal itself cannot answer per replica: a remote query takes its columns from one replica, and `hasColumnInTable` is folded into a constant. */
  async function replicasWithFingerprintColumn(fanout: ReplicaFanout): Promise<{ replicas: number; withColumn: number }> {
    const rows = await db.query<{ replica: string; create_table_query: string }>(
      `SELECT hostName() AS replica, create_table_query FROM ${allReplicas(fanout, 'system.tables')} WHERE database = currentDatabase() AND name = '${journalTable}'`,
    )
    const replicas = new Set<string>()
    const withColumn = new Set<string>()
    for (const row of rows) {
      replicas.add(row.replica)
      const names = createTableElementNames(row.create_table_query)
      if (!names) {
        throw new Error(
          `Cannot tell whether the journal table ${journalTable} has the ${FINGERPRINTS_COLUMN} column: cannot read its definition on replica ${row.replica}.`,
        )
      }
      if (names.includes(FINGERPRINTS_COLUMN)) withColumn.add(row.replica)
    }
    return { replicas: replicas.size, withColumn: withColumn.size }
  }

  /** When a replica does not list the journal, chkit cannot tell, and stops rather than read recorded fingerprints as missing. */
  async function detectFingerprintColumnFromTables(fanout: ReplicaFanout): Promise<boolean> {
    const { replicas, withColumn } = await replicasWithFingerprintColumn(fanout)
    if (withColumn > 0) {
      await waitForFingerprintColumnInTables(fanout)
      return true
    }
    if (replicas < fanout.replicas) {
      throw new Error(
        `Cannot tell whether the journal table ${journalTable} has the ${FINGERPRINTS_COLUMN} column: ${replicas} of ${fanout.replicas} replicas list it. Re-run chkit once every replica has the table.`,
      )
    }
    debug('journal', `no replica has the ${FINGERPRINTS_COLUMN} column`)
    return false
  }

  async function waitForFingerprintColumnInTables(fanout: ReplicaFanout): Promise<void> {
    await pRetry(async () => {
      const { withColumn } = await replicasWithFingerprintColumn(fanout)
      if (withColumn < fanout.replicas) {
        throw new Error(`waitForColumn: ${journalTable}.${FINGERPRINTS_COLUMN} not yet visible`)
      }
    }, { retries: 20, minTimeout: 500, factor: 1 })
  }

  async function waitForFingerprintColumn(fanout: ReplicaFanout): Promise<void> {
    if (columnsUnreadable) return await waitForFingerprintColumnInTables(fanout)
    await waitForColumn(db, await databaseName(), journalTable, FINGERPRINTS_COLUMN, { cluster })
  }

  /** A user that cannot ALTER the journal still migrates, without fingerprints. */
  async function ensureFingerprintColumn(): Promise<void> {
    if (fingerprintColumn || fingerprintColumnAdded) return
    fingerprintColumnAdded = true
    try {
      await db.command(`ALTER TABLE ${await qualifiedJournal()}${onCluster} ADD COLUMN IF NOT EXISTS ${FINGERPRINTS_COLUMN_DEFINITION}`)
    } catch (error) {
      debug('journal', `could not add ${FINGERPRINTS_COLUMN} — recording no fingerprints: ${errorText(error)}`)
      console.error(fingerprintColumnWarning(journalTable, error))
      return
    }
    const fanout = await replicaFanout()
    if (fanout) await waitForFingerprintColumn(fanout)
    fingerprintColumn = true
  }

  async function ensureSchemaUpgraded(): Promise<void> {
    try {
      await db.command(
        `ALTER TABLE ${await qualifiedJournal()}${onCluster} ADD COLUMN IF NOT EXISTS migration_completed Bool DEFAULT true`,
      )
      await db.command(
        `ALTER TABLE ${await qualifiedJournal()}${onCluster} ADD COLUMN IF NOT EXISTS operations ${OPERATIONS_TUPLE_TYPE} DEFAULT []`,
      )
      await db.command(
        `ALTER TABLE ${await qualifiedJournal()}${onCluster} ADD COLUMN IF NOT EXISTS ${FINGERPRINTS_COLUMN_DEFINITION}`,
      )
    } catch (error) {
      throw new Error(
        `The journal table ${journalTable} predates per-operation tracking and needs its new columns added. Run chkit once as a user that can ALTER it (as migrate --apply needs). ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }

  /** A read can land on a replica without the latest version, which the replica that ran the INSERT always has: read them all and keep the newest. */
  async function journalRows(where: string, limit = ''): Promise<MigrationRow[]> {
    const fingerprints = fingerprintColumn
    const fanout = await replicaFanout()
    const fingerprintSelect = `toJSONString(${FINGERPRINTS_COLUMN})`
    const columns = `name, toString(applied_at) AS applied_at, checksum, chkit_version, migration_completed, ${OPERATIONS_SELECT} AS operations${fingerprints ? `, ${fingerprintSelect} AS ${FINGERPRINTS_COLUMN}` : ''}`
    if (!fanout) {
      const sql = `SELECT ${columns} FROM ${journalTable} FINAL WHERE ${where} ORDER BY name${limit}`
      try {
        return await db.query<MigrationRow>(`${sql} SETTINGS select_sequential_consistency = 1`)
      } catch (error) {
        // A readonly = 1 user cannot change any setting.
        if (!isClickHouseError(error, READONLY)) throw error
        debug('journal', 'read-only user — reading the journal without select_sequential_consistency')
        return await db.query<MigrationRow>(sql)
      }
    }
    debug('journal', `reading the journal across ${fanout.replicas} replicas of cluster ${fanout.cluster}`)
    const latest = fingerprints ? `, latest.6 AS ${FINGERPRINTS_COLUMN}` : ''
    const versioned = fingerprints ? `, ${fingerprintSelect}` : ''
    return await db.query<MigrationRow>(
      `SELECT name, toString(latest.1) AS applied_at, latest.2 AS checksum, latest.3 AS chkit_version, latest.4 AS migration_completed, latest.5 AS operations${latest} FROM (SELECT name, argMax(tuple(applied_at, checksum, chkit_version, migration_completed, ${OPERATIONS_SELECT}${versioned}), applied_at) AS latest FROM clusterAllReplicas('${escapeSqlString(fanout.cluster)}', currentDatabase(), '${journalTable}') GROUP BY name) WHERE ${where} ORDER BY name${limit}`,
    )
  }

  async function insertState(state: MigrationRowState, fingerprints: boolean): Promise<void> {
    const fingerprintColumnName = fingerprints ? `, ${FINGERPRINTS_COLUMN}` : ''
    const fingerprintValue = fingerprints ? `, ${fingerprintsArrayLiteral(state.operations)}` : ''
    // Never as an asynchronous insert: what follows a journal write must run after it is stored.
    const insertSql = `INSERT INTO ${await qualifiedJournal()} (name, applied_at, checksum, chkit_version, migration_completed, operations${fingerprintColumnName}) SETTINGS async_insert = 0 VALUES ('${escapeSqlString(state.name)}', '${escapeSqlString(state.appliedAt)}', '${escapeSqlString(state.checksum)}', '${escapeSqlString(state.chkitVersion)}', ${state.migrationCompleted ? 'true' : 'false'}, ${operationsArrayLiteral(state.operations)}${fingerprintValue})`
    await whileDatabasePropagates(`write to ${journalTable}`, () => pRetry(() => db.command(insertSql), {
      retries: 4,
      minTimeout: 0,
      shouldRetry: async ({ error, attemptNumber }) => {
        if (!isRetryableInsertRace(error)) return false
        debug('journal', `insert race detected — retrying (attempt ${attemptNumber}/5)`)
        await sleep(attemptNumber * 150)
        return true
      },
    }))
  }

  async function trySyncReplica(): Promise<void> {
    if (replicaSyncSupported === undefined) {
      try {
        const rows = await db.query<{ engine: string }>(
          `SELECT engine FROM system.tables WHERE database = currentDatabase() AND name = '${journalTable}'`,
        )
        // Skip the sync only when the engine is known.
        replicaSyncSupported = rows[0] ? rows[0].engine.startsWith('Replicated') : true
      } catch {
        replicaSyncSupported = true
      }
    }
    if (!replicaSyncSupported) return
    try {
      await db.command(`SYSTEM SYNC REPLICA ${journalTable}`)
    } catch {
      // Non-replicated setups don't support SYSTEM SYNC REPLICA.
    }
  }

  return {
    get databaseMissing() {
      return _databaseMissing
    },

    async readJournal(): Promise<MigrationJournal> {
      debug('journal', 'reading journal')
      await ensureTable(false)
      if (_databaseMissing || tableMissing) {
        debug('journal', 'database or journal table missing — returning empty journal')
        return { version: 1, applied: [] }
      }
      await trySyncReplica()
      const rows = await journalRows('migration_completed = true')
      debug('journal', `journal has ${rows.length} applied entries`)
      return {
        version: 1,
        applied: rows.map((row) => ({
          name: row.name,
          appliedAt: row.applied_at,
          checksum: row.checksum,
        })),
      }
    },

    async readOperationOnEveryCopy(migrationName: string, statementIndex: number): Promise<EveryCopyRead> {
      await ensureTable(false)
      if (_databaseMissing || tableMissing) return { covered: true, op: undefined }
      const database = await databaseName()
      const [table] = await db.query<{ engine: string }>(
        `SELECT engine FROM system.tables WHERE database = currentDatabase() AND name = '${journalTable}'`,
      )
      const replicated = table === undefined || /^(Replicated|Shared)/.test(table.engine)
      // Without replication, only a declared cluster can show a single copy: behind a load balancer each server lists itself alone.
      const declaredCluster = fanoutOverride?.cluster ?? cluster
      if (!replicated && declaredCluster === undefined) return { covered: false }
      const fingerprints = fingerprintColumn ? `toJSONString(${FINGERPRINTS_COLUMN})` : `'[]'`
      const name = escapeSqlString(migrationName)
      // Each server must read its own copy: a scalar subquery would run only on the server that receives the query.
      const latest = `(SELECT count() AS present, argMax(tuple(toString(applied_at), ${OPERATIONS_SELECT}, ${fingerprints}), applied_at) AS latest FROM ${await qualifiedJournal()} WHERE name = '${name}') AS j`
      const columns = 'j.present AS present, j.latest.1 AS applied_at, j.latest.2 AS operations, j.latest.3 AS operation_fingerprints'
      const perCopy = replicated
        ? `SELECT r.replica_name AS replica, toJSONString(mapKeys(r.replica_is_active)) AS members, ${columns} FROM system.replicas AS r CROSS JOIN ${latest} WHERE r.database = '${escapeSqlString(database)}' AND r.table = '${journalTable}'`
        : `SELECT toString(serverUUID()) AS replica, toJSONString([toString(serverUUID())]) AS members, ${columns} FROM ${latest}`
      // An unavailable server must fail the read, never be skipped.
      const rows = await db.query<CopyRow>(
        `SELECT replica, members, present, applied_at, operations, operation_fingerprints FROM clusterAllReplicas('${escapeSqlString(declaredCluster ?? 'default')}', view(${perCopy}))`,
        { ...STRICT_CONTROL_SETTINGS, skip_unavailable_shards: 0 },
      )
      if (!replicated && (rows.length !== 1 || !SERVER_UUID.test(String(rows[0]?.replica)))) return { covered: false }
      return everyCopyRead(rows, (operations, fingerprintsValue) =>
        parseOperations(operations, fingerprintsValue).find((op) => op.operationIndex === statementIndex),
      )
    },

    async storesAttemptFences(): Promise<boolean> {
      await ensureTable(false)
      if (_databaseMissing || tableMissing) return true
      await ensureFingerprintColumn()
      return fingerprintColumn
    },

    async readStoredOperation(migrationName: string, statementIndex: number): Promise<OperationState | undefined> {
      await ensureTable(false)
      if (_databaseMissing || tableMissing) return undefined
      await trySyncReplica()
      const [row] = await journalRows(`name = '${escapeSqlString(migrationName)}'`, ' LIMIT 1')
      if (!row) return undefined
      return parseOperations(row.operations, row.operation_fingerprints).find((op) => op.operationIndex === statementIndex)
    },

    async readMigrationState(migrationName: string): Promise<MigrationRowState | null> {
      await ensureTable(false)
      if (_databaseMissing || tableMissing) return null
      await trySyncReplica()
      const rows = await journalRows(`name = '${escapeSqlString(migrationName)}'`, ' LIMIT 1')
      const written = lastWritten.get(migrationName)
      const row = rows[0]
      if (row) noteVersion(migrationName, row.applied_at)
      if (!row) return written ?? null
      const state: MigrationRowState = {
        name: row.name,
        appliedAt: row.applied_at,
        checksum: row.checksum,
        chkitVersion: row.chkit_version,
        migrationCompleted: parseBool(row.migration_completed),
        operations: parseOperations(row.operations, row.operation_fingerprints),
      }
      // SYSTEM SYNC REPLICA on one request does not make the next one read our write, and writing from a stale version would drop recorded progress.
      if (written && rowVersion(state.appliedAt) < rowVersion(written.appliedAt)) {
        debug('journal', `stale journal read for ${migrationName} — using the last written version`)
        return written
      }
      return state
    },

    async writeMigrationState(input: MigrationRowState): Promise<void> {
      const floor = newestVersion.get(input.name)
      const requested = rowVersion(input.appliedAt)
      const version =
        floor === undefined ? requested : Math.max(Number.isFinite(requested) ? requested : Date.now(), floor + 1)
      const state = {
        ...input,
        appliedAt: version === requested ? input.appliedAt : new Date(version).toISOString().replace('Z', ''),
        chkitVersion: CLI_VERSION,
      }
      if (_databaseMissing) {
        debug('journal', 'resetting databaseMissing flag — migration may have created the database')
        _databaseMissing = false
        bootstrapped = false
      }
      await ensureTable(true)
      if (_databaseMissing) {
        // The migration has yet to create the database; the INSERT would fall back to the server's default one.
        debug('journal', 'database still missing — skipping journal write')
        return
      }
      await ensureFingerprintColumn()
      await insertState(state, fingerprintColumn)
      // As a read returns it, so a fence counts only where it was stored.
      lastWritten.set(state.name, { ...state, operations: state.operations.map((op) => operationAsStored(op, fingerprintColumn)) })
      noteVersion(state.name, state.appliedAt)
      await trySyncReplica()
    },

    async lockTarget() {
      if (_databaseMissing) {
        _databaseMissing = false
        bootstrapped = false
      }
      await ensureTable(true)
      if (_databaseMissing) return null
      return { database: await databaseName(), journalTable, fanout: await replicaFanout() }
    },

    async appendEntry(entry: MigrationJournalEntry): Promise<void> {
      debug('journal', `appending entry: ${entry.name} (checksum: ${entry.checksum})`)
      // Keep the per-operation history written earlier in this migration's apply.
      const existing = await this.readMigrationState(entry.name)
      await this.writeMigrationState({
        name: entry.name,
        appliedAt: entry.appliedAt,
        checksum: entry.checksum,
        chkitVersion: CLI_VERSION,
        migrationCompleted: true,
        operations: existing?.operations ?? [],
      })
    },
  }
}
