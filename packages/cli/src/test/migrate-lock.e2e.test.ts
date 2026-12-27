import { performance } from 'node:perf_hooks'

import { describe, expect, test } from 'bun:test'

import { acquireMigrateLock, claimsSelectSql, LOCK_ROW_PREFIX } from '../commands/migrate/lock.js'
import { MigrateError } from '../commands/migrate/errors.js'
import { quiet, SHORT, TIMEOUT_MS, tryAcquire, withTarget } from './migrate-lock-fixture.js'

// #716: the migrate lock against a live server, with a short lease.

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
})
