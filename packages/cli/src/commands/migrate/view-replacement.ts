import type { ClickHouseExecutor } from '@chkit/clickhouse'
import { assertViewReplacementSafe } from '@chkit/core'

import type { JournalStore, OperationState } from '../../runtime/journal-store.js'
import { asCleanup } from './interrupt.js'

// Only the final metadata check can prove this refusal preceded submission.
// An identical error from the command itself must keep its recovery record.
export class UnsentViewReplacement extends Error {}

export async function checkViewBeforeSend(db: ClickHouseExecutor, sql: string, manual = false): Promise<void> {
  try {
    await assertViewReplacementSafe(db, sql, { manual })
  } catch (cause) {
    throw new UnsentViewReplacement(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

export async function clearRefusedAttempt(
  store: JournalStore,
  migration: string,
  checksum: string,
  attempt: OperationState,
  refusal: UnsentViewReplacement,
): Promise<void> {
  try {
    await asCleanup(async () => {
      const state = await store.readMigrationState(migration)
      const current = state?.operations.find((op) => op.operationIndex === attempt.operationIndex)
      // Async attempts have their own query ID. Sync attempts carry a unique
      // marker instead, since a nonempty query ID means async on resume.
      if (
        !state || state.migrationCompleted || state.checksum !== checksum ||
        current?.status !== 'started' || current.queryId !== attempt.queryId ||
        current.lastError !== attempt.lastError ||
        current.operationKey !== attempt.operationKey || current.operationType !== attempt.operationType
      ) {
        throw new Error('The journal no longer identifies this attempt.')
      }
      await store.writeMigrationState({ ...state, operations: state.operations.filter((op) => op !== current) })
    })
  } catch (error) {
    throw new Error(
      `${refusal.message} The view replacement was not sent, but chkit could not clear its attempt in ${migration} (statement ${attempt.operationIndex + 1}): ${error instanceof Error ? error.message : String(error)} Check the journal and review any before-retry SQL before applying again.`,
      { cause: error },
    )
  }
}
