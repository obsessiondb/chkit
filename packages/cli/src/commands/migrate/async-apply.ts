import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as defaultSleep } from 'node:timers/promises'

import { type ClickHouseExecutor, type ClickHouseSettings, isSubmitNotSentError, type QueryStatus, STRICT_CONTROL_SETTINGS } from '@chkit/clickhouse'
import { assertInitialLoadTargetAbsent, assertViewReplacementSafe } from '@chkit/core'

import { debug } from '../../runtime/debug.js'
import {
  type JournalStore,
  type MigrationRowState,
  type OperationState,
  resolveJournalTableName,
} from '../../runtime/journal-store.js'
import { rejectionRunsNothing } from '../../runtime/safety-markers.js'
import { CLI_VERSION } from '../../runtime/version.js'
import { inProgressChecksumMismatchError, MigrateError } from './errors.js'
import { asCleanup } from './interrupt.js'
import { asyncWithoutLockAccepted, migrateLockDisabled } from './lock.js'
import { assertCompletedStatement, hasStatementProgress } from './recovery.js'
import { checkViewBeforeSend, clearRefusedAttempt, UnsentViewReplacement } from './view-replacement.js'
import type { QueryTracker } from './query-intents.js'

const POLL_INTERVAL_MS = 5_000
// Splits the first poll interval, so a short statement ends early. Only its last poll counts toward the limits and logs.
const FIRST_INTERVAL_WAITS = [0.05, 0.15, 0.3, 0.5]
// Bounds query_log reads for partition pruning, with an hour for replica clock skew. A missed entry reads as no outcome, which stops a re-run instead of retrying.
const QUERY_LOG_MARGIN_MS = 3_600_000
// A poll can fail (gateway 504/524) while the async query keeps running on the server.
const MAX_TRANSIENT_POLL_ERRORS = 20
// An earlier release wrote the same text without a fence, so only OperationState.attemptFenced shows that the query id names this attempt alone.
export const ATTEMPT_RECORD_MARKER = 'submitted under its own query id; a retry reads its outcome from system.query_log'
// Replaced by ATTEMPT_RECORD_MARKER before the submit, so an attempt still prepared, with nothing of its id on the server, was never sent and can run again.
export const PREPARED_RECORD_MARKER = 'prepared under its own query id; not submitted yet'
// query_log is flushed on a timer, every 7.5 s by default, so an attempt that just ended may not have its entry yet.
const QUERY_LOG_FLUSH_RECHECKS = 5
const MAX_UNKNOWN_POLLS = 20
const QUERY_LOG_FLUSH_RECHECK_INTERVAL_MS = 2_000
// Without these, mutations, replicated ALTER/OPTIMIZE/TRUNCATE and ON CLUSTER DDL can finish once queued, and the statement is journaled complete too early.
// A SELECT or an INSERT is sent without them, so a profile that fixes one of them does not reject a load.
const ASYNC_COMPLETION_SETTINGS: ClickHouseSettings = {
  mutations_sync: '2',
  alter_sync: '2',
  distributed_ddl_task_timeout: '-1',
  distributed_ddl_output_mode: 'throw',
}

export function asyncSubmitSettings(sql: string, settings: ClickHouseSettings | undefined): ClickHouseSettings | undefined {
  if (rejectionRunsNothing(sql)) return settings
  // A server before ClickHouse 24.4 rejects lightweight_deletes_sync as unknown, so it is pinned only over a --setting value.
  const deletes = settings?.lightweight_deletes_sync === undefined ? {} : { lightweight_deletes_sync: '2' }
  return { ...settings, ...ASYNC_COMPLETION_SETTINGS, ...deletes }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface AsyncApplyInput {
  db: ClickHouseExecutor
  journalStore: JournalStore
  sql: string
  migrationName: string
  migrationChecksum: string
  statementIndex: number
  operationType: string
  operationKey: string
  fingerprint: string
  beforeRetry: string | null
  settings?: ClickHouseSettings
  queryTracker?: QueryTracker
  /** The run holds no migrate lock because the target database did not exist. */
  locklessBootstrap?: boolean
  /** Aborted by Ctrl-C: nothing more is sent, and polling stops. */
  signal?: AbortSignal
  log: (line: string) => void
  pollIntervalMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  known?: KnownOutcome
}

export type AsyncApplyResult =
  | { kind: 'completed'; operation: OperationState }
  | { kind: 'skipped'; operation: OperationState }

export async function applyAsyncStatement(input: AsyncApplyInput): Promise<AsyncApplyResult> {
  const {
    db,
    journalStore,
    sql,
    migrationName,
    migrationChecksum,
    statementIndex,
    operationType,
    operationKey,
    fingerprint,
    beforeRetry,
    settings,
    log,
    pollIntervalMs = POLL_INTERVAL_MS,
    sleep = defaultSleep,
    now = Date.now,
  } = input

  const initialMigrationState = acceptChangedChecksum(
    await journalStore.readMigrationState(migrationName),
    migrationName,
    migrationChecksum,
  )
  const priorOpState = initialMigrationState?.operations.find(
    (op) => op.operationIndex === statementIndex,
  )

  if (initialMigrationState !== null && priorOpState?.status === 'completed') {
    assertCompletedStatement(initialMigrationState, {
      migration: migrationName,
      index: statementIndex,
      fingerprint,
      cliVersion: CLI_VERSION,
    })
    log(
      `  ${operationType}: query_id=${priorOpState.queryId} already completed in prior run — skipping`,
    )
    return { kind: 'skipped', operation: priorOpState }
  }

  const { nowMs: serverNowMs, database } = await readServerState(db)
  // Without a record, check the id an earlier release submitted first attempts under, so an attempt whose record the journal lost is not run twice.
  const queryId = priorOpState?.queryId || makeDeterministicQueryId(database, resolveJournalTableName(), migrationName, statementIndex)
  debug(
    'migrate:async',
    `${migrationName}#${statementIndex} query_id=${queryId} type=${operationType}`,
  )
  const recorded =
    reusableOutcome(input.known, priorOpState, fingerprint) ??
    (await resolveRecordedAttempt({ db, journalStore, migrationName, op: priorOpState, fingerprint, sql, queryId, operationType, log, sleep }))
  if (recorded.kind === 'running') {
    if (recorded.afterTime === undefined || priorOpState === undefined) {
      throw runningElsewhereError({ operationType, statementIndex, migrationName, queryId, reason: recorded.reason })
    }
    log(
      `  ${operationType}: query_id=${queryId} already running on server — attaching to in-flight query`,
    )
    return await pollUntilTerminal({
      rejectionRunsNothing: rejectionRunsNothing(sql),
      db,
      journalStore,
      migrationState: initialMigrationState,
      migrationName,
      migrationChecksum,
      statementIndex,
      operationType,
      operationKey,
      fingerprint,
      queryId,
      pollAfterTime: recorded.afterTime,
      log,
      pollIntervalMs,
      sleep,
      now,
      // The query was started by an earlier run, so only its completion can be observed.
      submitPromise: null,
      startedAt: priorOpState.startedAt,
      signal: input.signal,
    })
  }

  // The run that submitted it ended before it journaled the outcome: record it, without compensating or resubmitting.
  if (recorded.kind === 'finished' && initialMigrationState !== null && priorOpState !== undefined) {
    const finishedOp = finishedRecordOf(priorOpState, now)
    await journalStore.writeMigrationState(upsertOperation(initialMigrationState, finishedOp, now))
    log(
      `  ${operationType}: previous attempt of query_id=${queryId} finished on the server — written=${formatRows(recorded.status.writtenRows)} (${formatBytes(recorded.status.writtenBytes)}) in ${Math.round((recorded.status.durationMs ?? 0) / 1000)}s, recording it as completed`,
    )
    return { kind: 'completed', operation: finishedOp }
  }

  // It may have finished, so running it again could load its rows twice, and before-retry SQL could remove rows that landed.
  // Write nothing, so a later run still finds a late query_log entry.
  if (recorded.kind === 'unknown') {
    throw outcomeUnknownError({ operationType, statementIndex, migrationName, queryId, reason: recorded.reason })
  }
  // Two runs without the lock could both submit the statement, each under an id of its own.
  if (input.locklessBootstrap) {
    throw new MigrateError(
      'async_needs_lock',
      `Async migration step ${operationType} (statement ${statementIndex + 1} of ${migrationName}) was not submitted: this run holds no migrate lock, because the target database did not exist when it started, and two runs without the lock could both submit it. The statements before it are recorded. Run chkit migrate --apply again: the database exists now, so that run takes the migrate lock and submits the statement.`,
    )
  }
  if (migrateLockDisabled() && !asyncWithoutLockAccepted()) {
    throw new MigrateError(
      'async_needs_lock',
      `Async migration step ${operationType} (statement ${statementIndex + 1} of ${migrationName}) was not submitted: CHKIT_MIGRATE_LOCK is off, so this run holds no migrate lock, and two runs without the lock could both submit it. The statements before it are recorded. Unset CHKIT_MIGRATE_LOCK and run chkit migrate --apply again to submit it under the lock. When the lock cannot work on this target (migrate_lock_unverifiable) and no other migrate runs against it, set CHKIT_MIGRATE_ASYNC_WITHOUT_LOCK=1 to submit it without the lock.`,
    )
  }

  input.signal?.throwIfAborted()
  const attemptQueryId = randomUUID()
  // An attempt that was never sent ran nothing, so its before-retry SQL must not run.
  if (recorded.kind === 'unsent') {
    log(`  ${operationType}: previous attempt of query_id=${queryId} was never sent — submitting async (query_id=${attemptQueryId})`)
  } else if (priorOpState !== undefined) {
    const prior =
      recorded.kind === 'failed'
        ? { status: 'failed', lastError: recorded.error }
        : priorOpState
    const errorTail = prior.lastError ? `: ${firstLine(prior.lastError)}` : ''
    log(
      `  ${operationType}: previous attempt of query_id=${queryId} is no longer running (status=${prior.status}${errorTail}) — running before-retry then resubmitting as query_id=${attemptQueryId}`,
    )
    // Journal the attempt failed BEFORE compensating: its QueryFinish can still reach query_log, and a re-run must not take it for this statement's outcome.
    if (recorded.kind === 'failed' && initialMigrationState !== null && beforeRetry !== null) {
      await journalStore.writeMigrationState(
        upsertOperation(
          initialMigrationState,
          {
            ...priorOpState,
            status: 'failed',
            finishedAt: isoWithoutZone(new Date(now())),
            lastError: prior.lastError,
          },
          now,
        ),
      )
    }
    if (beforeRetry !== null) {
      log(`  ${operationType}: running before-retry SQL`)
      if (input.queryTracker) {
        await input.queryTracker.command({ migration: migrationName, statementIndex, forwardSQL: sql, beforeRetry }, 'compensation', beforeRetry, settings)
      } else await db.command(beforeRetry, settings)
    }
  } else {
    log(`  ${operationType}: submitting async (query_id=${attemptQueryId})`)
  }

  if (operationType === 'create_table') {
    await assertInitialLoadTargetAbsent(sql, (query) => db.query(query, STRICT_CONTROL_SETTINGS))
  }

  // Refuse collisions before preparing an attempt. Recheck after the journal writes.
  await assertViewReplacementSafe(db, sql)

  // On the server clock, which also stamps query_log.
  const startedAt = isoWithoutZone(new Date(serverNowMs))

  // Persist the attempt BEFORE submitting. It is prepared first and moves to "may have been sent" only once the server returned the prepared record, so a re-run can tell an attempt that was never sent.
  const baseState = initialMigrationState ?? freshMigrationState(migrationName, migrationChecksum)
  const attemptRecord = (lastError: string): OperationState => ({
    operationIndex: statementIndex,
    operationKey,
    operationType,
    queryId: attemptQueryId,
    status: 'started',
    startedAt,
    finishedAt: null,
    lastError,
    fingerprint,
    attemptFenced: true,
  })
  const stored = { journalStore, migrationName, statementIndex, operationType, queryId: attemptQueryId, fingerprint, sleep }
  await journalStore.writeMigrationState(upsertOperation(baseState, attemptRecord(PREPARED_RECORD_MARKER), now))
  await assertAttemptStored({ ...stored, lastError: PREPARED_RECORD_MARKER })
  await journalStore.writeMigrationState(upsertOperation(baseState, attemptRecord(ATTEMPT_RECORD_MARKER), now))
  // Nothing was sent: put the record back to prepared, so a re-run runs it again without an abandon.
  const backToPrepared = async (error: unknown): Promise<void> => {
    try {
      // As cleanup, so an interrupted run sends it too.
      await asCleanup(() => journalStore.writeMigrationState(upsertOperation(baseState, attemptRecord(PREPARED_RECORD_MARKER), now)))
    } catch (revertError) {
      throw new Error(notRevertedMessage(error, revertError, migrationName), { cause: error })
    }
  }
  let stateAfterStart: MigrationRowState | null
  try {
    await assertAttemptStored({ ...stored, lastError: ATTEMPT_RECORD_MARKER })
    // Later ReplacingMergeTree writes need the row's stored applied_at.
    stateAfterStart = await journalStore.readMigrationState(migrationName)
    input.signal?.throwIfAborted()
    await input.queryTracker?.recordAsync({ migration: migrationName, statementIndex, forwardSQL: sql, beforeRetry }, attemptQueryId)
    await checkViewBeforeSend(db, sql)
    // Ctrl-C before the submit: provably not sent.
    input.signal?.throwIfAborted()
  } catch (error) {
    if (error instanceof UnsentViewReplacement) {
      await clearRefusedAttempt(journalStore, migrationName, migrationChecksum, attemptRecord(ATTEMPT_RECORD_MARKER), error)
      throw error.cause
    }
    await backToPrepared(error)
    throw error
  }
  const pollAfterTime = queryLogLowerBound(serverNowMs)
  // Aborted when the run stops without an outcome, so a request not sent yet never starts after the migrate lock is released.
  const submitAbort = new AbortController()
  const submitPromise = db.submit(sql, attemptQueryId, asyncSubmitSettings(sql, settings), { signal: submitAbort.signal })

  return await pollUntilTerminal({
    rejectionRunsNothing: rejectionRunsNothing(sql),
    db,
    journalStore,
    migrationState: stateAfterStart,
    migrationName,
    migrationChecksum,
    statementIndex,
    operationType,
    operationKey,
    fingerprint,
    queryId: attemptQueryId,
    pollAfterTime,
    log,
    pollIntervalMs,
    sleep,
    now,
    submitPromise,
    abortSubmit: () => submitAbort.abort(),
    backToPrepared,
    startedAt,
    signal: input.signal,
  })
}

interface PollUntilTerminalInput {
  db: ClickHouseExecutor
  journalStore: JournalStore
  migrationState: MigrationRowState | null
  migrationName: string
  migrationChecksum: string
  statementIndex: number
  operationType: string
  operationKey: string
  fingerprint: string
  queryId: string
  pollAfterTime: string
  log: (line: string) => void
  pollIntervalMs: number
  sleep: (ms: number) => Promise<void>
  now: () => number
  submitPromise: Promise<unknown> | null
  abortSubmit?: () => void
  /** For a submit that was never sent. */
  backToPrepared?: (error: unknown) => Promise<void>
  startedAt: string
  rejectionRunsNothing: boolean
  /** Ctrl-C: polling stops, and the record stays as it is. */
  signal?: AbortSignal
}

async function pollUntilTerminal(input: PollUntilTerminalInput): Promise<AsyncApplyResult> {
  const {
    db,
    journalStore,
    migrationState,
    migrationName,
    migrationChecksum,
    statementIndex,
    operationType,
    operationKey,
    fingerprint,
    queryId,
    pollAfterTime,
    log,
    pollIntervalMs,
    sleep,
    now,
    submitPromise,
    startedAt,
  } = input

  let submitError: Error | null = null
  let submitAbandoned = false
  // The run does not wait for a submit that may never settle. The fenced started record stays for the next run.
  const abandonSubmit = () => {
    input.abortSubmit?.()
    submitAbandoned = true
  }
  const stopWithoutOutcome = (reason: string): MigrateError => {
    abandonSubmit()
    const submitTail = submitError ? `, and the submit request failed (${describeError(submitError)})` : ''
    return outcomeUnknownError({ operationType, statementIndex, migrationName, queryId, reason: `${reason}${submitTail}` })
  }
  // Keeps the rejection from surfacing as unhandled; polling decides the outcome.
  const submitPromiseGuarded =
    submitPromise === null
      ? null
      : submitPromise.catch((error: unknown) => {
          submitError = error instanceof Error ? error : new Error(String(error))
        })

  const pollStartedAt = now()
  let transientPollErrors = 0
  let unknownPolls = 0
  // A query seen on the server was sent, whatever its submit error says.
  let seenOnServer = false
  const firstWaits = pollIntervalMs > 0 ? [...FIRST_INTERVAL_WAITS] : []
  const signal = input.signal
  let onAbort: (() => void) | undefined
  const interrupted = signal ? new Promise<void>((resolve) => {
    onAbort = resolve
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', onAbort, { once: true })
  }) : undefined
  const stopIfInterrupted = () => {
    if (!signal?.aborted) return
    abandonSubmit()
    throw new Error(`Async migration step ${operationType} (statement ${statementIndex + 1} of ${migrationName}, query_id ${queryId}) was submitted, and the run was interrupted (SIGINT) before its outcome: the query keeps running on the server, its record stays, and a re-run attaches to it or reads its outcome.`)
  }
  try {
    for (;;) {
      const waitMs = pollIntervalMs * (firstWaits.shift() ?? 1)
      const early = firstWaits.length > 0
      await (interrupted ? Promise.race([sleep(waitMs), interrupted]) : sleep(waitMs))
      stopIfInterrupted()
      // The executor proved the submit was never sent, so a re-run can submit it again without an abandon.
      if (submitError !== null && isSubmitNotSentError(submitError) && !seenOnServer && input.backToPrepared) {
        const notSent: Error = submitError
        abandonSubmit()
        await input.backToPrepared(notSent)
        throw new Error(
          `Async migration step ${operationType} (query_id ${queryId}) was not sent: the submit request never reached ClickHouse (${describeError(notSent)}), so it was not submitted. Re-run \`chkit migrate --apply\`: an attempt that was never sent runs again.`,
          { cause: notSent },
        )
      }
      let status: QueryStatus
      try {
        status = await db.queryStatus(queryId, { afterTime: pollAfterTime, includeBeforeStart: true })
        transientPollErrors = 0
      } catch (pollError) {
        stopIfInterrupted()
        if (early) {
          // A gateway can hold each failing poll for minutes, so one failure ends the early checks.
          firstWaits.length = 0
          debug('migrate:async', `${migrationName}#${statementIndex} early poll failed: ${describeError(pollError)}`)
          continue
        }
        // The query is very likely still running on the server, so a failed poll must not abort the migration.
        transientPollErrors += 1
        unknownPolls = 0
        const failedElapsed = Math.floor((now() - pollStartedAt) / 1000)
        if (transientPollErrors > MAX_TRANSIENT_POLL_ERRORS) {
          throw stopWithoutOutcome(`polling failed ${transientPollErrors}× in a row (${describeError(pollError)})`)
        }
        log(
          `  ${operationType}: poll request failed (${describeError(pollError)}) — load may still be running, retrying (elapsed ${failedElapsed}s)`,
        )
        continue
      }
      stopIfInterrupted()
      const elapsedSec = Math.floor((now() - pollStartedAt) / 1000)

      // A submit error (a gateway 524, a lost response) says nothing about the outcome: only the server's record for the id decides it.
      if (!early) unknownPolls = status.status === 'unknown' ? unknownPolls + 1 : 0
      if (unknownPolls >= MAX_UNKNOWN_POLLS) {
        try {
          status = await finalOutcomeCheck({ db, queryId, operationType, pollAfterTime, sleep })
        } catch (error) {
          const cause = error instanceof Error && error.cause !== undefined ? error.cause : error
          throw stopWithoutOutcome(`the final check of every replica failed (${describeError(cause)})`)
        }
        if (status.status === 'unknown') {
          throw stopWithoutOutcome(`polling found it neither running nor in system.query_log ${unknownPolls}× in a row`)
        }
        unknownPolls = 0
      }
      // After the final check too: it can find the query.
      if (status.status !== 'unknown') seenOnServer = true
      if (early && (status.status === 'unknown' || status.status === 'running')) continue

      if (status.status === 'finished') {
        const finishedSec = Math.round((status.durationMs ?? 0) / 1000)
        const finishedOp: OperationState = {
          operationIndex: statementIndex,
          operationKey,
          operationType,
          queryId,
          status: 'completed',
          startedAt,
          finishedAt: isoWithoutZone(new Date(now())),
          lastError: '',
          fingerprint,
        }
        const baseState =
          migrationState ?? freshMigrationState(migrationName, migrationChecksum)
        // A proxy still holding the submit's response must not keep the run, or its migrate lock.
        try {
          await journalStore.writeMigrationState(
            upsertOperation(baseState, finishedOp, now),
          )
        } finally {
          abandonSubmit()
        }
        log(
          `  ${operationType}: finished — written=${formatRows(status.writtenRows)} (${formatBytes(status.writtenBytes)}) in ${finishedSec}s`,
        )
        return { kind: 'completed', operation: finishedOp }
      }

      if (status.status === 'failed') {
        // A statement that failed while it ran can have applied some writes, so its fenced started record stays for the operator to reconcile.
        if (status.beforeStart !== true || !input.rejectionRunsNothing) {
          abandonSubmit()
          throw failedWhileRunningError({ operationType, statementIndex, migrationName, queryId, error: status.error ?? '<unknown>', beforeStart: status.beforeStart === true })
        }
        const failedOp: OperationState = {
          operationIndex: statementIndex,
          operationKey,
          operationType,
          queryId,
          status: 'failed',
          startedAt,
          finishedAt: isoWithoutZone(new Date(now())),
          lastError: status.error ?? '<unknown>',
          fingerprint,
          // A rejection the server recorded for this id: a re-run may retry it.
          attemptFenced: true,
        }
        const baseState =
          migrationState ?? freshMigrationState(migrationName, migrationChecksum)
        try {
          await journalStore.writeMigrationState(
            upsertOperation(baseState, failedOp, now),
          )
        } finally {
          abandonSubmit()
        }
        throw new Error(
          `Async migration step ${operationType} failed (query_id ${queryId}): ${status.error ?? '<unknown>'}`,
        )
      }

      if (status.status === 'running') {
        log(progressLine(operationType, status, elapsedSec))
        continue
      }

      log(
        `  ${operationType}: status unknown — still polling (elapsed ${elapsedSec}s)`,
      )
    }
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    if (submitPromiseGuarded && !submitAbandoned) {
      await submitPromiseGuarded.catch(() => {})
    }
  }
}

// Defense in depth: applyMigration re-keys an edited in-progress state before any statement runs.
function acceptChangedChecksum(
  state: MigrationRowState | null,
  migrationName: string,
  migrationChecksum: string,
): MigrationRowState | null {
  if (state === null || state.migrationCompleted || state.checksum === migrationChecksum) return state
  if (hasStatementProgress(state)) {
    throw inProgressChecksumMismatchError({
      migration: migrationName,
      journalChecksum: state.checksum,
      fileChecksum: migrationChecksum,
      async: true,
    })
  }
  return { ...state, checksum: migrationChecksum }
}

// A 'not running' answer leads to before-retry SQL (e.g. a TRUNCATE) and a resubmit, so it must cover every replica: an unreadable one fails the check.
// Without a started attempt only system.processes is read: a fresh server has no system.query_log until its first flush.
async function checkInFlight(
  db: ClickHouseExecutor,
  queryId: string,
  operationType: string,
  attemptLowerBound: string | undefined,
): Promise<QueryStatus> {
  try {
    return await db.queryStatus(
      queryId,
      attemptLowerBound === undefined
        ? { everyReplica: true, runningOnly: true }
        : { everyReplica: true, afterTime: attemptLowerBound, includeBeforeStart: true },
    )
  } catch (error) {
    if (attemptLowerBound !== undefined && QUERY_LOG_ACCESS_DENIED.test(describeError(error))) {
      throw new MigrateError(
        'async_outcome_unknown',
        `Async migration step ${operationType} (query_id ${queryId}): the ClickHouse user cannot read system.query_log, which tells whether the previous attempt finished (${describeError(error)}). Nothing was resubmitted and no before-retry SQL ran. Grant SELECT ON system.query_log to the user; until then a re-run of \`chkit migrate --apply\` stops here too.`,
        { cause: error },
      )
    }
    const message = `Async migration step ${operationType} (query_id ${queryId}): could not check whether a previous attempt is still running (${describeError(error)}). Nothing was resubmitted and no before-retry SQL ran — re-run \`chkit migrate --apply\`.`
    throw attemptLowerBound === undefined
      ? new Error(message, { cause: error })
      : new MigrateError('async_outcome_unknown', message, { cause: error })
  }
}

const QUERY_LOG_ACCESS_DENIED = /(ACCESS_DENIED|Code: 497|Not enough privileges)[\s\S]*query_log|query_log[\s\S]*(ACCESS_DENIED|Code: 497)/

export type RecordedAttempt =
  /** afterTime is set when the record is fenced, so its id names that attempt alone. */
  | { kind: 'running'; afterTime: string | undefined; reason: string }
  | { kind: 'finished'; status: QueryStatus }
  /** The server's failure of the fenced id. */
  | { kind: 'failed'; error: string }
  /** An attempt of this statement without a server-recorded outcome. */
  | { kind: 'unknown'; reason: string }
  /** A prepared attempt a fresh journal read shows was never sent: it ran nothing. */
  | { kind: 'unsent' }
  /** No attempt to resolve: none, a rejection the server recorded, or an abandon. */
  | { kind: 'ended' }

const NO_ENTRY_REASON =
  'system.query_log has no entry for its query id (query logging is off for the user, query_log is flushed later than chkit waits, or the run stopped before it submitted the statement)'
const UNFENCED_REASON =
  "an earlier chkit release recorded it, or the journal could not store the record's fence (it has no operation_fingerprints column), so its query id may name earlier attempts too"
const UNVERIFIED_FAILURE_REASON =
  'the journal records it as failed, but not from a rejection the server recorded before it started (an earlier chkit release recorded it, it failed while it ran, or a run lost its submit response), so some of its writes may have been applied'
const WHILE_PROCESSING_REASON =
  'the server reports it failed while it ran (ExceptionWhileProcessing), and a statement that fails while it runs can leave some of its writes applied (parts of an INSERT ... SELECT, a DDL that ran on some hosts)'
export const BEFORE_START_EFFECTS_REASON =
  "the server reports it was rejected before it started (ExceptionBeforeStart), but a statement other than a SELECT or an INSERT can apply effects before that (an ALTER's mutation keeps running in system.mutations, or applied to some partitions before one failed)"
const STALE_PREPARED_REASON =
  'the journal records it as prepared, not sent, but chkit cannot read every copy of the journal to rule out a newer record of it (one that may have been sent)'
const OTHER_SQL_REASON =
  "it ran other SQL than the statement now has (an edit, or a plugin's onBeforeApply rewrite)"
const NOT_RECORDED_RUNNING =
  'but its query id was not recorded by this chkit release for that attempt alone, so chkit cannot tell its outcome from system.query_log once it ends'
const FAILED_RUNNING =
  'but the journal records that attempt as failed, so chkit does not attach to it, and the next chkit migrate --apply runs the statement again (after its before-retry SQL, when it has one)'
// Must match the text abandon.ts writes.
const ABANDONED_PREFIX = 'abandoned via chkit migrate --abandon (was '

export interface KnownOutcome {
  op: OperationState
  recorded: RecordedAttempt
}

/** Only an outcome query_log settled stands; one without an outcome is looked up again right before the statement runs. */
export function reusableOutcome(known: KnownOutcome | undefined, op: OperationState | undefined, fingerprint: string): RecordedAttempt | undefined {
  if (known === undefined || op === undefined || known.recorded.kind === 'ended') return undefined
  const same =
    known.op.queryId === op.queryId &&
    known.op.status === op.status &&
    known.op.lastError === op.lastError &&
    known.op.fingerprint === fingerprint
  return same ? known.recorded : undefined
}

/** Only a fenced record's id names its attempt alone. An unfenced started record, or a failed one that no server failure or abandon recorded, may have finished, so it is unknown once it no longer runs. */
export async function resolveRecordedAttempt(input: {
  db: ClickHouseExecutor
  journalStore: JournalStore
  migrationName: string
  op: OperationState | undefined
  fingerprint: string
  /** When known: only it can show that a rejection ran nothing. */
  sql: string | undefined
  queryId: string
  operationType: string
  log: (line: string) => void
  sleep: (ms: number) => Promise<void>
}): Promise<RecordedAttempt> {
  const { db, op, fingerprint, queryId, operationType, sleep } = input
  const recorded = op !== undefined && op.queryId !== ''
  const otherSql = op !== undefined && op.fingerprint !== '' && op.fingerprint !== fingerprint
  // Only this release writes a prepared record, and only under an id of its own.
  const prepared = recorded && op.status === 'started' && op.lastError === PREPARED_RECORD_MARKER
  const fenced = recorded && op.status === 'started' && op.attemptFenced === true && !prepared
  const afterTime = fenced || prepared ? queryLogLowerBound(journalTimeMs(op.startedAt)) : undefined
  let status = await checkInFlight(db, queryId, operationType, afterTime)
  if (afterTime !== undefined && status.status === 'unknown') {
    input.log(
      `  ${operationType}: previous attempt of query_id=${queryId} is not running and has no outcome in system.query_log yet — checking again while query_log is flushed`,
    )
    status = await recheckThroughFlush(db, queryId, operationType, afterTime, sleep)
  }
  if (status.status === 'running') {
    if (otherSql) {
      // A running attempt of other SQL, kept by --abandon and an edit, must not finish as this one.
      throw new Error(
        `Async migration step ${operationType} (query_id ${queryId}): an earlier attempt with different SQL is still running on the server. ${stopRunningAdvice(queryId)}`,
      )
    }
    return { kind: 'running', afterTime, reason: op?.status === 'failed' ? FAILED_RUNNING : NOT_RECORDED_RUNNING }
  }
  if (op !== undefined && afterTime !== undefined) {
    if (status.status === 'finished') return otherSql ? { kind: 'unknown', reason: OTHER_SQL_REASON } : { kind: 'finished', status }
    if (status.status === 'failed') {
      if (status.beforeStart !== true) return { kind: 'unknown', reason: WHILE_PROCESSING_REASON }
      return input.sql !== undefined && rejectionRunsNothing(input.sql)
        ? { kind: 'failed', error: status.error ?? '<unknown>' }
        : { kind: 'unknown', reason: BEFORE_START_EFFECTS_REASON }
    }
    if (!prepared) return { kind: 'unknown', reason: NO_ENTRY_REASON }
    return (await preparedIsCurrent(input.journalStore, input.migrationName, op))
      ? { kind: 'unsent' }
      : { kind: 'unknown', reason: STALE_PREPARED_REASON }
  }
  if (!recorded || op.status === 'completed') return { kind: 'ended' }
  if (op.status === 'started') return { kind: 'unknown', reason: UNFENCED_REASON }
  return isRecordedFailure(op) ? { kind: 'ended' } : { kind: 'unknown', reason: UNVERIFIED_FAILURE_REASON }
}

/** One replica can return a prepared row that another has superseded with an attempt that may have been sent. A read that fails counts as no. */
async function preparedIsCurrent(journalStore: JournalStore, migrationName: string, op: OperationState): Promise<boolean> {
  try {
    const read = await journalStore.readOperationOnEveryCopy(migrationName, op.operationIndex)
    if (!read.covered) return false
    const current = read.op
    return current?.status === 'started' && current.queryId === op.queryId && current.lastError === PREPARED_RECORD_MARKER
  } catch {
    return false
  }
}

function isRecordedFailure(op: OperationState): boolean {
  return op.attemptFenced === true || op.lastError.startsWith(ABANDONED_PREFIX)
}

export function finishedRecordOf(op: OperationState, now: () => number): OperationState {
  return { ...op, status: 'completed', finishedAt: isoWithoutZone(new Date(now())), lastError: '' }
}

async function finalOutcomeCheck(input: {
  db: ClickHouseExecutor
  queryId: string
  operationType: string
  pollAfterTime: string
  sleep: (ms: number) => Promise<void>
}): Promise<QueryStatus> {
  const status = await checkInFlight(input.db, input.queryId, input.operationType, input.pollAfterTime)
  if (status.status !== 'unknown') return status
  return await recheckThroughFlush(input.db, input.queryId, input.operationType, input.pollAfterTime, input.sleep)
}

function failedWhileRunningError(input: {
  operationType: string
  statementIndex: number
  migrationName: string
  queryId: string
  error: string
  beforeStart: boolean
}): MigrateError {
  const what = input.beforeStart
    ? `was rejected before it started (ExceptionBeforeStart): ${input.error}. A statement other than a SELECT or an INSERT can apply effects before that (an ALTER's mutation keeps running in system.mutations, or applied to some partitions before one failed)`
    : `failed while it ran: ${input.error}. A statement that fails while it runs can leave some of its writes applied (parts of an INSERT ... SELECT, a DDL that ran on some hosts)`
  return new MigrateError(
    'async_outcome_unknown',
    `Async migration step ${input.operationType} (statement ${input.statementIndex + 1} of ${input.migrationName}, query_id ${input.queryId}) ${what}, so chkit does not run it, or its before-retry SQL, again. Check in ClickHouse what the statement applied. ${recordOutcomeAdvice(input.migrationName)}`,
  )
}

async function recheckThroughFlush(
  db: ClickHouseExecutor,
  queryId: string,
  operationType: string,
  afterTime: string,
  sleep: (ms: number) => Promise<void>,
): Promise<QueryStatus> {
  let status: QueryStatus = { status: 'unknown' }
  for (let recheck = 0; recheck < QUERY_LOG_FLUSH_RECHECKS && status.status === 'unknown'; recheck += 1) {
    await sleep(QUERY_LOG_FLUSH_RECHECK_INTERVAL_MS)
    status = await checkInFlight(db, queryId, operationType, afterTime)
  }
  return status
}

// A read can land on a replica that has not got the write yet.
const STORED_ATTEMPT_READS = 5
const STORED_ATTEMPT_READ_INTERVAL_MS = 1_000

/** Only the journal knows the random id, and only the fence stops an earlier release from resuming the record without recording it failed first. */
async function assertAttemptStored(input: {
  journalStore: JournalStore
  migrationName: string
  statementIndex: number
  operationType: string
  queryId: string
  fingerprint: string
  lastError: string
  sleep: (ms: number) => Promise<void>
}): Promise<void> {
  let stored: OperationState | undefined
  let readError: unknown
  for (let read = 0; read < STORED_ATTEMPT_READS; read += 1) {
    if (read > 0) await input.sleep(STORED_ATTEMPT_READ_INTERVAL_MS)
    try {
      stored = await input.journalStore.readStoredOperation(input.migrationName, input.statementIndex)
      readError = undefined
    } catch (error) {
      readError = error
      continue
    }
    if (
      stored?.status === 'started' &&
      stored.queryId === input.queryId &&
      stored.fingerprint === input.fingerprint &&
      stored.lastError === input.lastError &&
      stored.attemptFenced === true
    ) return
  }
  const prefix = `Async migration step ${input.operationType} (query_id ${input.queryId})`
  if (stored?.queryId === input.queryId && stored.attemptFenced !== true) {
    throw new MigrateError(
      'async_attempt_unfenced',
      `${prefix}: the journal stored the attempt without its fence, because it has no operation_fingerprints column, so it was not submitted and stays prepared. An earlier chkit release could resume an attempt stored that way and run its before-retry SQL without recording it, which loses rows. Add the column with a user that can alter the journal (ALTER TABLE <database>.${resolveJournalTableName()} ADD COLUMN IF NOT EXISTS operation_fingerprints Array(String) DEFAULT [] ON every replica, or any chkit migrate --apply by that user), then run chkit migrate --apply again: it submits the statement, and the statements that completed stay completed.`,
    )
  }
  const tail = readError === undefined ? '' : ` (${describeError(readError)})`
  throw new Error(
    `${prefix}: the journal did not return the attempt's record${tail}, so it was not submitted. Re-run \`chkit migrate --apply\`: an attempt that was never sent runs again.`,
    readError === undefined ? undefined : { cause: readError },
  )
}

function notRevertedMessage(error: unknown, revertError: unknown, migrationName: string): string {
  return `${describeError(error)}. The attempt was never sent, but chkit could not put its record back to prepared (${describeError(revertError)}), so the next chkit migrate --apply stops with async_outcome_unknown: run chkit migrate --apply --abandon ${migrationName} to run it again.`
}

/** A killed statement can still have applied effects, so the operator reconciles before applying. */
export function stopRunningAdvice(queryId: string): string {
  return `Wait for it to finish, or stop it with KILL QUERY WHERE query_id = '${queryId}'. A stopped statement can still have applied effects (an ALTER's mutation keeps running, see system.mutations), so check what it applied and reconcile before you run chkit migrate --apply again: until its outcome is known, migrate stops with async_outcome_unknown.`
}

function runningElsewhereError(input: {
  operationType: string
  statementIndex: number
  migrationName: string
  queryId: string
  reason: string
}): MigrateError {
  return new MigrateError(
    'async_outcome_unknown',
    `Async migration step ${input.operationType} (statement ${input.statementIndex + 1} of ${input.migrationName}, query_id ${input.queryId}) is still running on the server, ${input.reason}. Nothing was submitted and no before-retry SQL ran. ${stopRunningAdvice(input.queryId)}`,
  )
}

export function outcomeUnknownError(input: {
  operationType: string
  statementIndex: number
  migrationName: string
  queryId: string
  reason: string
}): MigrateError {
  return new MigrateError(
    'async_outcome_unknown',
    `Async migration step ${input.operationType} (statement ${input.statementIndex + 1} of ${input.migrationName}, query_id ${input.queryId}): the journal records an attempt of it and no replica runs it, but chkit cannot tell whether it finished: ${input.reason}. Nothing was submitted and no before-retry SQL ran. Check in ClickHouse whether the statement's rows reached its target. ${recordOutcomeAdvice(input.migrationName)}`,
  )
}

function recordOutcomeAdvice(migrationName: string): string {
  return `Then record what you found: chkit migrate --apply --mark-applied ${migrationName} if it applied all of its writes, or chkit migrate --apply --mark-not-applied ${migrationName} once nothing it applied is left (its before-retry SQL runs before it is submitted again), and apply again; the statements recorded as completed do not run again. Or reconcile every statement of ${migrationName} that already ran and run chkit migrate --apply --abandon ${migrationName}, which runs the migration again from statement 1.`
}

// The journal returns DateTime64 without a zone, all of it UTC.
function journalTimeMs(value: string): number {
  const iso = value.trim().replace(' ', 'T')
  return Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`)
}

function queryLogLowerBound(startedMs: number): string {
  return new Date(startedMs - QUERY_LOG_MARGIN_MS).toISOString()
}

async function readServerState(db: ClickHouseExecutor): Promise<{ nowMs: number; database: string }> {
  const [row] = await db.query<{ now_ms: number | string; database: string }>(
    'SELECT toUnixTimestamp64Milli(now64(3)) AS now_ms, currentDatabase() AS database',
  )
  const nowMs = Number(row?.now_ms)
  if (!Number.isFinite(nowMs) || typeof row?.database !== 'string' || row.database === '') {
    throw new Error('Could not read the ClickHouse server time and database for an async statement.')
  }
  return { nowMs, database: row.database }
}

export function upsertOperation(
  state: MigrationRowState,
  op: OperationState,
  now: () => number,
): MigrationRowState {
  const others = state.operations.filter(
    (existing) => existing.operationIndex !== op.operationIndex,
  )
  const operations = [...others, op].sort(
    (a, b) => a.operationIndex - b.operationIndex,
  )
  return {
    ...state,
    appliedAt: isoWithoutZone(new Date(now())),
    operations,
    // Only applyMigration sets it.
    migrationCompleted: state.migrationCompleted,
  }
}

export function freshMigrationState(
  migrationName: string,
  checksum: string,
): MigrationRowState {
  return {
    name: migrationName,
    appliedAt: '1970-01-01 00:00:00.000',
    checksum,
    chkitVersion: '',
    migrationCompleted: false,
    operations: [],
  }
}

/** The id earlier releases submitted first attempts under, so this format must not change. Now only checked in system.processes when the journal has no record of the statement. */
export function makeDeterministicQueryId(
  database: string,
  journalTable: string,
  migrationName: string,
  statementIndex: number,
): string {
  const hex = createHash('sha256')
    .update(`chkit:${database}:${journalTable}:${migrationName}:${statementIndex}`)
    .digest('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-')
}

function progressLine(
  operationLabel: string,
  status: QueryStatus,
  elapsedSec: number,
): string {
  const rows = formatRows(status.writtenRows)
  const bytes = formatBytes(status.writtenBytes)
  return `  ${operationLabel}: written=${rows} (${bytes}), elapsed ${elapsedSec}s`
}

function formatRows(value: number | undefined): string {
  if (value === undefined || value === 0) return '0 rows'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M rows`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K rows`
  return `${value} rows`
}

function formatBytes(value: number | undefined): string {
  if (value === undefined || value === 0) return '0 B'
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MiB`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`
  return `${value} B`
}

export function isoWithoutZone(date: Date): string {
  return date.toISOString().replace('Z', '')
}

function firstLine(value: string): string {
  return value.split('\n')[0] ?? value
}
