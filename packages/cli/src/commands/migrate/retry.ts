import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { statementFingerprint } from '@chkit/core'

import type { JournalStore } from '../../runtime/journal-store.js'
import { checksumSQL } from '../../runtime/migration-store.js'
import {
  extractExecutableStatements,
  extractMigrationOperationSummaries,
  extractStatementOperations,
} from '../../runtime/safety-markers.js'
import { retryMismatchError, statementIdentities, verifyRetryEdit } from './recovery.js'

export interface RetryResume {
  action: 'resume'
  migration: string
  previousChecksum: string
  checksum: string
  totalStatements: number
  completedStatements: number
  /** 1-based; null when every statement already completed. */
  resumeAtStatement: number | null
  unmarkedCompletedStatements: number
  /** Recorded without a fingerprint, so nothing checks their SQL. */
  positionOnlyCompletedStatements: number
}

export type RetryNoopReason =
  | 'already_applied'
  | 'not_in_scope'
  | 'empty_migration'
  | 'not_in_progress'
  | 'checksum_unchanged'

export interface RetryNoop {
  action: 'none'
  migration: string
  reason: RetryNoopReason
}

export type RetryResolution = RetryResume | RetryNoop

/** A target that is not an edited in-progress migration is a no-op, so the same command can run against every environment. */
export async function resolveRetry(
  input: {
    migration: string
    migrationsDir: string
    pending: readonly string[]
    emptyMigrations: readonly string[]
    appliedNames: ReadonlySet<string>
    /** apply then checks the SQL of the statements that ran, against what the plugins return. */
    pluginsRewriteStatements: boolean
  },
  deps: { journalStore: JournalStore },
): Promise<RetryResolution> {
  const { migration } = input
  if (input.appliedNames.has(migration)) return { action: 'none', migration, reason: 'already_applied' }
  if (!input.pending.includes(migration)) return { action: 'none', migration, reason: 'not_in_scope' }
  if (input.emptyMigrations.includes(migration)) return { action: 'none', migration, reason: 'empty_migration' }
  const state = await deps.journalStore.readMigrationState(migration)
  if (state === null) return { action: 'none', migration, reason: 'not_in_progress' }
  if (state.migrationCompleted) return { action: 'none', migration, reason: 'already_applied' }
  const sql = await readFile(join(input.migrationsDir, migration), 'utf8')
  const checksum = checksumSQL(sql)
  if (state.checksum === checksum) return { action: 'none', migration, reason: 'checksum_unchanged' }
  const statements = extractExecutableStatements(sql)
  const identities = statementIdentities(
    extractStatementOperations(sql),
    statements.map((statement) => (input.pluginsRewriteStatements ? undefined : statementFingerprint(statement))),
    extractMigrationOperationSummaries(sql),
  )
  const check = verifyRetryEdit(state.operations, identities)
  if (!check.ok) throw retryMismatchError(migration, check)
  return {
    action: 'resume',
    migration,
    previousChecksum: state.checksum,
    checksum,
    totalStatements: identities.length,
    completedStatements: check.completed,
    resumeAtStatement: check.resumeIndex === null ? null : check.resumeIndex + 1,
    unmarkedCompletedStatements: check.unmarkedCompleted,
    positionOnlyCompletedStatements: check.positionOnlyCompleted,
  }
}
