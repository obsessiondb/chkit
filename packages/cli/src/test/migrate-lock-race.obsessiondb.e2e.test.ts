import { randomUUID } from 'node:crypto'

import { describe, expect, test } from 'bun:test'

import { MigrateError } from '../commands/migrate/errors.js'
import type { MigrateLock } from '../commands/migrate/lock.js'
import { createLiveExecutor, getLiveEnv } from './e2e-testkit.js'
import { TIMEOUT_MS, tryAcquire, withTarget } from './migrate-lock-fixture.js'

// #716: on ObsessionDB the claims land on whichever server takes each request,
// so this checks that every acknowledged claim is read back from both.
describe('migrate lock on a live server (#716)', () => {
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
