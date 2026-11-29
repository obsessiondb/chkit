import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'

import { describe, expect, test } from 'bun:test'

import { resolveReplicaFanout, type ClickHouseExecutor } from '@chkit/clickhouse'

import { acquireMigrateLock, claimsSelectSql, LOCK_ROW_PREFIX, LOCK_TIMINGS, type LockTarget, type MigrateLock } from '../commands/migrate/lock.js'
import { MigrateError } from '../commands/migrate/errors.js'
import { createLiveExecutor, createPrefix, getLiveEnv, quoteIdent, waitForTable } from './e2e-testkit.js'

// #716: the migrate lock against a live server, with a short lease. On a
// multi-replica target the claims land on whichever replica takes each
// request, so these runs check that every acknowledged claim is read back.

const TIMEOUT_MS = 180_000
// Two consecutive heartbeat write+read-back cycles plus the interval must fit
// within validMs on a remote replicated target. Keep the lease longer so the
// expiry test's crashed run has lapsed by the time its claim expires.
const SHORT = { ...LOCK_TIMINGS, leaseMs: 25_000, validMs: 20_000, heartbeatMs: 1_000, observeMarginMs: 2_000, attempts: 1 }
const quiet = { log: () => {} }

async function withTarget(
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

async function tryAcquire(db: ClickHouseExecutor, target: LockTarget, newId: () => string = randomUUID): Promise<MigrateLock | MigrateError> {
  return await acquireMigrateLock(db, target, quiet, { timings: SHORT, newId }).catch((error: unknown) => {
    if (error instanceof MigrateError) return error
    throw error
  })
}

describe('migrate lock on a live server (#716)', () => {
  test('a held lock stops another run until it is released', async () => {
    await withTarget('lock_held', async (db, target, other) => {
      const held = await acquireMigrateLock(db, target, quiet, { timings: SHORT })
      const refused = await tryAcquire(other, target)
      expect(refused).toBeInstanceOf(MigrateError)
      expect((refused as MigrateError).code).toBe('migrate_locked')
      expect((refused as MigrateError).message).toContain(`pid ${process.pid}`)
      // Heartbeats keep it held past the lease. The first renewal is sent
      // within validMs of the claim and holds for validMs from its send, so
      // a run still holding after 2 * validMs renewed at least twice.
      await Bun.sleep(2 * SHORT.validMs + 1_000)
      held.assertHeld()
      expect(((await tryAcquire(other, target)) as MigrateError).code).toBe('migrate_locked')
      await held.release()
      const next = await acquireMigrateLock(db, target, quiet, { timings: SHORT })
      await next.release()
    })
  }, TIMEOUT_MS)

  test('the claim of a run that stopped without releasing it expires after the lease', async () => {
    await withTarget('lock_expiry', async (db, target, other) => {
      // No heartbeat within the test: the run stopped.
      const crashed = await acquireMigrateLock(db, target, quiet, { timings: { ...SHORT, heartbeatMs: 600_000 } })
      expect(((await tryAcquire(other, target)) as MigrateError).code).toBe('migrate_locked')
      await Bun.sleep(SHORT.leaseMs + 500)
      expect(() => crashed.assertHeld()).toThrow('lost the migrate lock')
      const name = LOCK_ROW_PREFIX + crashed.claimId
      // Read on the idle connection: the next holder heartbeats on db.
      const readCrashed = async () => {
        const rows = await other.query<{ name: string; released: unknown }>(
          claimsSelectSql(target, name),
          target.fanout ? undefined : { select_sequential_consistency: '1' },
        )
        return rows.find((row) => row.name === name)
      }
      expect(String((await readCrashed())?.released)).toMatch(/^(false|0)$/)

      // The takeover first watches the stale claim for validMs + observeMarginMs,
      // then releases it: record the waits and log lines in their order.
      const events: string[] = []
      const started = performance.now()
      const next = await acquireMigrateLock(db, target, { log: (line) => events.push(line) }, {
        timings: SHORT,
        sleep: async (ms) => {
          events.push(`sleep ${ms}`)
          await Bun.sleep(ms)
          // Still not released when the wait ends.
          events.push(`released after sleep: ${String((await readCrashed())?.released)}`)
        },
      })
      try {
        expect(performance.now() - started).toBeGreaterThanOrEqual(SHORT.validMs + SHORT.observeMarginMs)
        const waited = events.indexOf(`sleep ${SHORT.validMs + SHORT.observeMarginMs}`)
        const released = events.findIndex((line) =>
          new RegExp(`^Released the migrate lock of claim ${crashed.claimId}: .*which stopped without releasing it\\.$`).test(line),
        )
        expect(waited, events.join('\n')).toBeGreaterThanOrEqual(0)
        expect(events[waited + 1], events.join('\n')).toMatch(/^released after sleep: (false|0)$/)
        expect(released, events.join('\n')).toBeGreaterThan(waited + 1)
        expect(String((await readCrashed())?.released)).toMatch(/^(true|1)$/)
      } finally {
        await next.release()
      }
    })
  }, TIMEOUT_MS)

  test('of runs that claim at once, at most one takes the lock', async () => {
    await withTarget('lock_race', async (_db, target) => {
      const executors = Array.from({ length: 4 }, () => createLiveExecutor(getLiveEnv()))
      try {
        for (let round = 0; round < 10; round++) {
          const runs = executors.map((executor) => {
            const minted: string[] = []
            const result = tryAcquire(executor, target, () => {
              const id = randomUUID()
              minted.push(id)
              return id
            })
            return { minted, result }
          })
          const results = await Promise.all(runs.map((run) => run.result))
          const holders = results.filter((result): result is MigrateLock => !(result instanceof MigrateError))
          expect(holders.length).toBeLessThanOrEqual(1)
          for (const holder of holders) await holder.release()
          for (const [index, result] of results.entries()) {
            if (result instanceof MigrateError) {
              expect(result.code).toBe('migrate_locked')
              const competingIds = runs.filter((_, owner) => owner !== index).flatMap((run) => run.minted)
              expect(competingIds.some((id) => result.message.includes(`claim ${id}:`)), result.message).toBe(true)
            }
          }
        }
      } finally {
        await Promise.all(executors.map((executor) => executor.close()))
      }
    })
  }, TIMEOUT_MS)
})
