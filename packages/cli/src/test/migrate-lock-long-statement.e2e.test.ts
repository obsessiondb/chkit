import { expect, test } from 'bun:test'
import { performance } from 'node:perf_hooks'

import { resolveReplicaFanout } from '@chkit/clickhouse'

import { acquireMigrateLock } from '../commands/migrate/lock.js'
import { MigrateError } from '../commands/migrate/errors.js'
import { createLiveExecutor, createPrefix, getLiveEnv, quoteIdent, waitForTable } from './e2e-testkit.js'
import { LOCAL, quiet } from './migrate-lock-fixture.js'

// #874: the run's statements go through a session client, which takes one
// query at a time, while its heartbeats renew the claim on a session-less
// client of their own (openConcurrent, as migrate does). Heartbeats on the
// main client would wait for the statement or be refused, and the lock would
// lapse during it.

const TIMEOUT_MS = 180_000
// About 9 s at 0.25 s per row. The first renewal is sent within validMs of the claim
// and holds for validMs from its send, so a run still holding after 2 * validMs renewed
// at least twice.
const ROWS = 36

test('heartbeats keep the migrate lock held through a long statement on the main client', async () => {
  const db = createLiveExecutor(getLiveEnv())
  const other = createLiveExecutor(getLiveEnv())
  const heartbeatDb = db.openConcurrent?.()
  expect(heartbeatDb).toBeDefined()
  const database = `${createPrefix('lock_long')}db`
  const journalTable = '_chkit_migrations'
  const events = `${quoteIdent(database)}.events`
  await db.command(`CREATE DATABASE ${quoteIdent(database)}`)
  try {
    await db.command(
      `CREATE TABLE ${quoteIdent(database)}.${journalTable} (name String, applied_at DateTime64(3, 'UTC'), checksum String, ` +
        "chkit_version String, migration_completed Bool DEFAULT true, operations Array(Tuple(operation_index Int32, operation_key String, operation_type String, query_id String, status LowCardinality(String), started_at DateTime64(3, 'UTC'), finished_at Nullable(DateTime64(3, 'UTC')), last_error String)) DEFAULT []) " +
        'ENGINE = ReplacingMergeTree(applied_at) ORDER BY (name) SETTINGS index_granularity = 1',
    )
    await db.command(`CREATE TABLE ${events} (id UInt64) ENGINE = MergeTree ORDER BY id`)
    await waitForTable(db, database, journalTable)
    await waitForTable(db, database, 'events')
    const target = { database, journalTable, fanout: await resolveReplicaFanout(db) }
    const held = await acquireMigrateLock(db, target, { ...quiet, heartbeatDb }, { timings: LOCAL })
    try {
      const started = performance.now()
      await db.command(`INSERT INTO ${events} SELECT number FROM numbers(${ROWS}) WHERE sleepEachRow(0.25) = 0 SETTINGS max_block_size = 1`)
      expect(performance.now() - started).toBeGreaterThan(2 * LOCAL.validMs)
      held.assertHeld()
      const refused = await acquireMigrateLock(other, target, quiet, { timings: LOCAL }).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(MigrateError)
      expect((refused as MigrateError).code).toBe('migrate_locked')
      expect((refused as MigrateError).message).toContain(`claim ${held.claimId}:`)
      expect((refused as MigrateError).message).toContain(`pid ${process.pid}`)
    } finally {
      await held.release()
    }
    const next = await acquireMigrateLock(other, target, quiet, { timings: LOCAL })
    await next.release()
  } finally {
    await db.command(`DROP DATABASE IF EXISTS ${quoteIdent(database)} SYNC`)
    await heartbeatDb?.close()
    await db.close()
    await other.close()
  }
}, TIMEOUT_MS)
