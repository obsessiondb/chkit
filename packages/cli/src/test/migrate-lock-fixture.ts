import { randomUUID } from 'node:crypto'

import type { ClickHouseExecutor } from '@chkit/clickhouse'
import { resolveReplicaFanout } from '@chkit/clickhouse'

import { acquireMigrateLock, LOCK_TIMINGS, type LockTarget, type MigrateLock } from '../commands/migrate/lock.js'
import { MigrateError } from '../commands/migrate/errors.js'
import { createLiveExecutor, createPrefix, getLiveEnv, quoteIdent, waitForTable } from './e2e-testkit.js'

export const TIMEOUT_MS = 180_000
// Two consecutive heartbeat write+read-back cycles plus the interval must fit
// within validMs on a remote replicated target. Keep the lease longer so the
// expiry test's crashed run has lapsed by the time its claim expires.
export const SHORT = { ...LOCK_TIMINGS, leaseMs: 25_000, validMs: 20_000, heartbeatMs: 1_000, observeMarginMs: 2_000, attempts: 1 }
// For tests that run only on the local server.
export const LOCAL = { ...SHORT, leaseMs: 5_000, validMs: 4_000, heartbeatMs: 250, observeMarginMs: 500 }
export const quiet = { log: () => {} }

export async function withTarget(
  label: string,
  run: (db: ClickHouseExecutor, target: LockTarget, other: ClickHouseExecutor) => Promise<void>,
): Promise<void> {
  const db = createLiveExecutor(getLiveEnv())
  // Another run's connection: an executor takes one request at a time.
  const other = createLiveExecutor(getLiveEnv())
  const database = `${createPrefix(label)}db`
  const journalTable = '_chkit_migrations'
  await db.command(`CREATE DATABASE ${quoteIdent(database)}`)
  try {
    await db.command(
      `CREATE TABLE ${quoteIdent(database)}.${journalTable} (name String, applied_at DateTime64(3, 'UTC'), checksum String, ` +
        "chkit_version String, migration_completed Bool DEFAULT true, operations Array(Tuple(operation_index Int32, operation_key String, operation_type String, query_id String, status LowCardinality(String), started_at DateTime64(3, 'UTC'), finished_at Nullable(DateTime64(3, 'UTC')), last_error String)) DEFAULT []) " +
        'ENGINE = ReplacingMergeTree(applied_at) ORDER BY (name) SETTINGS index_granularity = 1',
    )
    await waitForTable(db, database, journalTable)
    await run(db, { database, journalTable, fanout: await resolveReplicaFanout(db) }, other)
  } finally {
    await db.command(`DROP DATABASE IF EXISTS ${quoteIdent(database)} SYNC`)
    await db.close()
    await other.close()
  }
}

export async function tryAcquire(db: ClickHouseExecutor, target: LockTarget, newId: () => string = randomUUID): Promise<MigrateLock | MigrateError> {
  return await acquireMigrateLock(db, target, quiet, { timings: SHORT, newId }).catch((error: unknown) => {
    if (error instanceof MigrateError) return error
    throw error
  })
}
