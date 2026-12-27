import { performance } from 'node:perf_hooks'

import { describe, expect, test } from 'bun:test'

import { acquireMigrateLock, claimsSelectSql, LOCK_ROW_PREFIX } from '../commands/migrate/lock.js'
import type { MigrateError } from '../commands/migrate/errors.js'
import { LOCAL, quiet, TIMEOUT_MS, tryAcquire, withTarget } from './migrate-lock-fixture.js'

// #716: the migrate lock against a live server, with a short lease. A lock held
// through its renewals, its refusal of another run and its release are in
// migrate-lock-long-statement.e2e.test.ts.

describe('migrate lock on a live server (#716)', () => {
  test('the claim of a run that stopped without releasing it expires after the lease', async () => {
    await withTarget('lock_expiry', async (db, target, other) => {
      // No heartbeat within the test: the run stopped.
      const crashed = await acquireMigrateLock(db, target, quiet, { timings: { ...LOCAL, heartbeatMs: 600_000 } })
      expect(((await tryAcquire(other, target)) as MigrateError).code).toBe('migrate_locked')
      await Bun.sleep(LOCAL.leaseMs + 500)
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
        timings: LOCAL,
        sleep: async (ms) => {
          events.push(`sleep ${ms}`)
          await Bun.sleep(ms)
          // Still not released when the wait ends.
          events.push(`released after sleep: ${String((await readCrashed())?.released)}`)
        },
      })
      try {
        expect(performance.now() - started).toBeGreaterThanOrEqual(LOCAL.validMs + LOCAL.observeMarginMs)
        const waited = events.indexOf(`sleep ${LOCAL.validMs + LOCAL.observeMarginMs}`)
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
})
