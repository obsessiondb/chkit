import { mkdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import process from 'node:process'

import { assertServerIndexGranularity, type ClickHouseExecutor, type ClickHouseSettings } from '@chkit/clickhouse'
import { configuredIndexGranularity, statementFingerprint, type ResolvedChxConfig } from '@chkit/core'

import {
  defineFlags,
  typedFlags,
  type ChxPluginCommand,
  type ChxPluginCommandContext,
  type ParsedFlags,
  type PluginRuntime,
  type TableScope,
} from '../../plugins.js'
import { resolveDirs } from '../../runtime/config.js'
import { emitJson } from '../../runtime/json-output.js'
import { debug } from '../../runtime/debug.js'
import { GLOBAL_FLAGS, TABLE_FLAG } from '../../runtime/global-flags.js'
import { createJournalStore, type MigrationRowState } from '../../runtime/journal-store.js'
import {
  findChecksumMismatches,
  listMigrations,
  readSnapshot,
  type MigrationJournal,
  type MigrationJournalEntry,
} from '../../runtime/migration-store.js'
import { resolveTableScope, tableKeysFromDefinitions } from '../../runtime/table-scope.js'

import { abandonMigrationState, abandonReport, readAbandonableState } from './abandon.js'
import { applyMigration } from './apply.js'
import { markReport, markUnderLock, readStoppedStatement, renderMarkText, type MarkTarget } from './mark-outcome.js'
import { findPendingNonSelectBarriers } from './barrier.js'
import { scanDestructive } from './destructive.js'
import { inspectPendingSql, type SchemaWarning } from './pending-sql.js'
import { lostClauseWarnings } from './lost-clauses.js'
import { emptyMigrationsError, journalChangedError, MigrateError, nonSelectBarrierError } from './errors.js'
import { assertNotInterrupted, withInterrupt, type InterruptLock } from './interrupt.js'
import { acquireMigrateLock, guardExecutor, migrateLockDisabled, type LockTarget, type MigrateLock } from './lock.js'
import {
  emitAbandonJson,
  emitApplySummaryJson,
  emitChecksumMismatchJson,
  emitDestructiveBlockedJson,
  emitEmptyMigrationsBlockedJson,
  emitNoPending,
  emitNoScopeMatch,
  emitPlanJson,
  renderAbandonPlanOnlyNotice,
  renderAbandonText,
  renderApplied,
  renderApplySummary,
  renderMigrationLog,
  renderPlanOnlyNotice,
  renderPlanText,
  renderSchemaWarnings,
  type MigrateMode,
} from './output.js'
import {
  confirmAbandon,
  confirmApply,
  confirmDestructiveExecution,
  isBackgroundOrCI,
  printDestructiveOperationDetails,
} from './prompts.js'
import { resolveRecoveryTargets } from './recovery.js'
import { resolveRetry, type RetryResolution } from './retry.js'
import { filterPendingByScope } from './scope.js'
import { assertInsertSettingsChangeable, insertSettingsOverrideWarning, mergeMigrationSettings, parseSettingFlags } from './settings.js'
import { extractExecutableStatements, extractStatementOperations } from '../../runtime/safety-markers.js'
import { createQueryTracker, queryTrackingDisabled, type QueryContext, type QueryIdentity, type QueryTracker } from './query-intents.js'
import { abandonRecovery, assertCancellationClear, assertCancellationUnfinished, cancelPredecessor, freshRecoveryExecutor, finishRecovery, expandRecoveryPlan, markCancellationPending, settleCompensation, prepareCancellation, resolveQueryIdentity } from './cancellation.js'

const MIGRATE_FLAGS = defineFlags([
  TABLE_FLAG,
  { name: '--apply', type: 'boolean', description: 'Apply pending migrations on ClickHouse (no prompt)' },
  { name: '--execute', type: 'boolean', description: 'Alias for --apply' },
  { name: '--allow-destructive', type: 'boolean', description: 'Allow destructive migrations tagged with risk=danger' },
  {
    name: '--retry',
    type: 'string',
    description: 'Resume a failed migration after editing its file (skips completed statements)',
    placeholder: '<migration>',
  },
  {
    name: '--abandon',
    type: 'string',
    description: 'Reset a failed migration so the next apply runs it from statement 1 (journal only; previews without --apply)',
    placeholder: '<migration>',
  },
  {
    name: '--mark-applied',
    type: 'string',
    description: 'Record that the statement which stopped with async_outcome_unknown ran, so the next apply continues after it (journal only; previews without --apply)',
    placeholder: '<migration>',
  },
  {
    name: '--mark-not-applied',
    type: 'string',
    description: 'Record that the statement which stopped with async_outcome_unknown did not run, so the next apply runs it again (journal only; previews without --apply)',
    placeholder: '<migration>',
  },
  {
    name: '--break-lock',
    type: 'string',
    description: 'Release the migrate lock claim of a run that is no longer running, then take the lock',
    placeholder: '<claim>',
  },
  {
    name: '--setting',
    type: 'string[]',
    description: 'ClickHouse query setting sent with each migration statement, e.g. max_table_size_to_drop=0 (repeatable)',
    placeholder: '<name=value>',
  },
  { name: '--cancel-lock-queries', type: 'boolean', description: 'Cancel the tracked queries of the stopped --break-lock run before recovery (requires --apply)' },
] as const)

export const migrateCommand: ChxPluginCommand = {
  name: 'migrate',
  description: 'Review or execute pending migrations',
  flags: MIGRATE_FLAGS,
  run: cmdMigrate,
}

type JournalStore = ReturnType<typeof createJournalStore>

/** Shared state resolved once by prepareMigration and threaded through the phases. */
interface MigrateContext {
  jsonMode: boolean
  executeRequested: boolean
  allowDestructive: boolean
  /** Effective settings sent with every migration statement. */
  settings: ClickHouseSettings | undefined
  mode: MigrateMode
  migrationsDir: string
  metaDir: string
  db: ClickHouseExecutor
  journalStore: JournalStore
  config: ResolvedChxConfig
  flags: ParsedFlags
  pluginRuntime: PluginRuntime
  tableScope: TableScope
  journal: MigrationJournal
  files: string[]
  appliedNames: ReadonlySet<string>
  pendingAll: string[]
  retryTarget: string | undefined
  abandonTarget: string | undefined
  markTarget: MarkTarget | undefined
  /** Runs `fn` holding the migrate lock (#716). */
  withLock: WithLock
  queryTracker: () => QueryTracker | undefined
  /** Whether this run applies without the migrate lock because the target database did not exist (#767). */
  locklessBootstrap: () => boolean
  completeRecovery?: () => Promise<void>
  /** Aborted by a first Ctrl-C while `withLock` runs: no new statement starts. */
  signal: AbortSignal
  /** --cancel-lock-queries was passed. */
  cancelQueries: boolean
  /** Fails while a stopped run's recovery is unfinished; read-only, no lock. */
  assertRecoveryClear: () => Promise<void>
}

/**
 * `selectedFiles` are the migrations this run applies; `abandon` names the
 * migration --abandon resets, which also releases it from unfinished recovery.
 */
type WithLock = <T>(fn: () => Promise<T>, options?: WithLockOptions) => Promise<T>
interface WithLockOptions { selectedFiles?: readonly string[]; abandon?: string }

interface ScopeResolution {
  /** --table matched no table, so no migration is selected. */
  noScopeMatch: boolean
  pending: string[]
  undeterminedScope: string[]
}

/** What this run would apply, resolved before any gate. */
interface PendingPlan extends ScopeResolution {
  schemaWarnings: SchemaWarning[] | undefined
  emptyMigrations: string[]
  retry: RetryResolution | undefined
}

/** The parts of the migrate context that --abandon reads. */
type AbandonContext = Pick<
  MigrateContext,
  'jsonMode' | 'executeRequested' | 'journalStore' | 'tableScope' | 'appliedNames' | 'files' | 'metaDir'
> & { withLock?: WithLock }

/** How --abandon asks before it changes the journal without --apply. */
interface AbandonPrompt {
  /** Whether someone can answer a prompt: a TTY outside CI. */
  isInteractive: () => boolean
  confirm: (migration: string) => Promise<boolean>
}

const TERMINAL_PROMPT: AbandonPrompt = {
  isInteractive: () => !isBackgroundOrCI(),
  confirm: confirmAbandon,
}

async function cmdMigrate(runCtx: ChxPluginCommandContext): Promise<undefined | number> {
  const ctx = await prepareMigration(runCtx)
  if (ctx.abandonTarget !== undefined) return runAbandon(ctx, ctx.abandonTarget)
  if (ctx.markTarget !== undefined) return runMarkOutcome(ctx, ctx.markTarget)
  // A migration generated for another index_granularity default would create
  // tables unlike the ones chkit planned for (#466).
  await assertServerIndexGranularity(ctx.db, configuredIndexGranularity(ctx.config))

  const checksumExit = await runChecksumGate(ctx)
  if (checksumExit !== undefined) return checksumExit

  const plan = await resolvePendingPlan(ctx)
  if (plan.pending.length === 0) {
    // Only a recovery needs the lock with nothing to apply: it may still finish.
    if (ctx.cancelQueries) return ctx.withLock(async () => renderNothingPending(ctx, plan))
    if (ctx.executeRequested) await ctx.assertRecoveryClear()
    return renderNothingPending(ctx, plan)
  }

  const planExit = await renderPlan(ctx, plan)
  if (planExit !== undefined) return planExit

  const emptyExit = runEmptyMigrationGate(ctx, plan)
  if (emptyExit !== undefined) return emptyExit

  await runBarrierGate(ctx, plan.pending)

  const confirmExit = await runConfirmGate(ctx)
  if (confirmExit !== undefined) return confirmExit

  const destructiveExit = await runDestructiveGate(ctx, plan)
  if (destructiveExit !== undefined) return destructiveExit

  return applyPending(ctx, plan)
}

/** Parse flags, resolve deps, run onConfigLoaded, and load the pending set. */
async function prepareMigration(runCtx: ChxPluginCommandContext): Promise<MigrateContext> {
  const { flags, config, configPath, pluginRuntime, pluginContext } = runCtx
  const f = typedFlags(flags, [...GLOBAL_FLAGS, ...MIGRATE_FLAGS] as const)
  const executeRequested = f['--apply'] === true || f['--execute'] === true
  const allowDestructive = f['--allow-destructive'] === true
  const flagSettings = parseSettingFlags(f['--setting'])
  const urlSettings = pluginContext.urlInsertSettings
  const settings = mergeMigrationSettings(flagSettings, urlSettings)
  const tableSelector = f['--table']
  const jsonMode = f['--json'] === true
  const { retryTarget, abandonTarget, markTarget } = resolveRecoveryTargets(flags)
  const cancelQueries = f['--cancel-lock-queries'] === true
  if (cancelQueries && (f['--apply'] !== true || !f['--break-lock'] || abandonTarget !== undefined || migrateLockDisabled() || queryTrackingDisabled())) {
    throw new MigrateError('invalid_usage', '--cancel-lock-queries requires explicit --apply, --break-lock <claim>, an enabled migrate lock and query tracking, and no --abandon.')
  }
  const overrideWarning = insertSettingsOverrideWarning(flagSettings, urlSettings)
  if (overrideWarning) console.error(overrideWarning)

  const { migrationsDir, metaDir } = resolveDirs(config)
  debug(
    'migrate',
    `flags: execute=${executeRequested}, allowDestructive=${allowDestructive}, json=${jsonMode}, ` +
      `retry=${retryTarget ?? '-'}, abandon=${abandonTarget ?? '-'}`,
  )

  if (!pluginContext.hasExecutor) {
    throw new Error('clickhouse config is required for migrate (journal is stored in ClickHouse)')
  }
  // Every request of the run, journal writes included, first checks that
  // the run still holds the migrate lock, once it took it (#716).
  let heldLock: MigrateLock | undefined
  let queryTracker: QueryTracker | undefined
  let locklessBootstrap = false
  let completeRecovery: (() => Promise<void>) | undefined
  const rawDb = cancelQueries ? freshRecoveryExecutor(pluginContext.executor) : pluginContext.executor
  const initialIdentity = cancelQueries ? await resolveQueryIdentity(rawDb, config.clickhouse?.cluster) : undefined
  const recoveryCluster = initialIdentity?.cluster
  if (initialIdentity && !recoveryCluster) throw new MigrateError('migrate_cancellation_failed', 'Explicit recovery requires an attested cluster.')
  const interrupt = new AbortController()
  const db = guardExecutor(rawDb, () => {
    heldLock?.assertHeld()
    assertNotInterrupted(interrupt.signal)
  })
  const journalStore = createJournalStore(db, config.clickhouse?.cluster, initialIdentity && recoveryCluster
    ? { cluster: recoveryCluster, replicas: initialIdentity.serverUUIDs.length } : undefined)
  const breakLock = f['--break-lock']
  // Progress lines go to stderr in --json mode, so stdout stays one JSON document.
  const log = jsonMode ? (line: string) => console.error(line) : (line: string) => console.log(line)
  // With query tracking off, ordinary runs skip the recovery barrier entirely.
  const checkRecoveryClear = async (target: LockTarget | null, allowedClaim?: string, identity?: QueryIdentity) => {
    if (target === null || (queryTrackingDisabled() && !cancelQueries)) return
    await assertCancellationClear(rawDb, target, allowedClaim, identity)
  }
  const withLock: WithLock = async (fn, options = {}) => {
    const lock: InterruptLock = {}
    return await withInterrupt(interrupt, lock, () => withLockHeld(fn, options, lock))
  }
  const withLockHeld = async <T>(fn: () => Promise<T>, { selectedFiles = [], abandon }: WithLockOptions, interruptLock: InterruptLock): Promise<T> => {
    // Every run that writes passes here first, interactive or not (#790).
    await assertInsertSettingsChangeable(rawDb, flagSettings, urlSettings)
    if (migrateLockDisabled()) {
      console.error('⚠ CHKIT_MIGRATE_LOCK is off: this run takes no migrate lock, so a concurrent migrate can apply the same statements.')
      const target = await journalStore.lockTarget()
      if (abandon === undefined) await checkRecoveryClear(target)
      const result = await fn()
      interrupt.signal.throwIfAborted()
      if (abandon !== undefined && target !== null && !queryTrackingDisabled()) await abandonRecovery(rawDb, target, abandon)
      return result
    }
    const target = await journalStore.lockTarget()
    if (target === null) {
      if (cancelQueries) throw new MigrateError('migrate_cancellation_failed', 'The database/journal does not exist; cancellation cannot be verified.')
      console.error(
        '⚠ The target database does not exist yet, so the journal cannot hold the migrate lock: this run takes none. ' +
          'Do not start another migrate against this target until it finishes.',
      )
      locklessBootstrap = true
      try {
        return await fn()
      } finally {
        locklessBootstrap = false
      }
    }
    const heartbeatDb = rawDb.openConcurrent?.()
    try {
      let identity: QueryIdentity | undefined = initialIdentity
      if (!identity && !queryTrackingDisabled() && rawDb.commandTracked && rawDb.queryControl) {
        try { identity = await resolveQueryIdentity(rawDb, config.clickhouse?.cluster) }
        catch (error) {
          if (cancelQueries) throw error
          debug('migrate:queries', `query tracking unavailable: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (cancelQueries && !identity) throw new MigrateError('migrate_cancellation_failed', 'This executor cannot safely track/cancel queries.')
      let cancellation = cancelQueries && identity && breakLock ? await prepareCancellation(rawDb, target, identity, breakLock) : undefined
      if (cancellation) {
        const contexts: QueryContext[] = []
        for (const file of selectedFiles) {
          const state = await journalStore.readMigrationState(file)
          if (state?.operations.some((op) => op.status !== 'completed' && op.queryId !== '')) throw new MigrateError('migrate_cancellation_failed', `Explicit recovery cannot attach the historical async attempt in ${file}. Finish async recovery before using --cancel-lock-queries.`)
          const sql = await readFile(join(migrationsDir, file), 'utf8')
          const summaries = extractStatementOperations(sql)
          for (const [statementIndex, forwardSQL] of extractExecutableStatements(sql).entries()) {
            const operation = summaries[statementIndex]
            if (operation && operation.mode !== 'sync') throw new MigrateError('migrate_cancellation_failed', 'Explicit recovery requires a fully synchronous selected migration plan.')
            contexts.push({ migration: file, statementIndex, forwardSQL, beforeRetry: operation?.beforeRetry ?? null })
          }
        }
        cancellation = await expandRecoveryPlan(rawDb, target, cancellation, contexts)
      }
      if (abandon === undefined) await checkRecoveryClear(target, cancellation?.claim, cancellation?.identity)
      const migrationHooks = pluginRuntime.plugins.some((item) => item.plugin.hooks?.onBeforeApply || item.plugin.hooks?.onAfterApply)
      if (cancelQueries && migrationHooks) throw new MigrateError('migrate_cancellation_failed', 'Cancellation cannot cover arbitrary migration plugin hooks.')
      const trackedIdentity = migrationHooks ? undefined : identity
      const lock = await acquireMigrateLock(rawDb, target, {
        breakLock: cancellation?.claim ?? breakLock, log, heartbeatDb, queryTracking: trackedIdentity,
        ...(cancellation ? { takeover: { claim: cancellation.claim, holder: cancellation.holder, beforeRelease: () => markCancellationPending(rawDb, target, cancellation),
          resumePending: (reservations) => assertCancellationUnfinished(rawDb, target, cancellation, reservations),
        } } : {}),
      })
      heldLock = lock
      interruptLock.claim = lock.claimId
      try {
        if (abandon === undefined) await checkRecoveryClear(target, cancellation?.claim, cancellation?.identity)
        // The recovery steps' requests go through rawDb, past the guard.
        interrupt.signal.throwIfAborted()
        const recovery = cancellation ? await cancelPredecessor(rawDb, target, cancellation, lock) : undefined
        completeRecovery = recovery ? async () => { interrupt.signal.throwIfAborted(); await finishRecovery(rawDb, target, recovery, lock); completeRecovery = undefined } : undefined
        queryTracker = trackedIdentity ? createQueryTracker({ db: rawDb, target, identity: trackedIdentity, lock, signal: interrupt.signal, ...(cancellation && recovery ? { recovery: { targets: [...recovery.obligations, ...cancellation.extra].map((item) => item.target), sources: [...recovery.obligations, ...cancellation.extra].flatMap((item) => item.source ? [item.source] : []), statements: [...recovery.obligations, ...cancellation.extra], afterCompensation: (table) => settleCompensation(rawDb, target, cancellation, table, lock) } } : {}), log }) : undefined
        const result = await fn()
        await completeRecovery?.()
        interrupt.signal.throwIfAborted()
        if (abandon !== undefined && !queryTrackingDisabled()) await abandonRecovery(rawDb, target, abandon, lock)
        return result
      } catch (error) {
        // A step that retries or wraps the guard's error (a poll loop, a
        // statement error) reports the lost lock, with its code (#716).
        lock.assertHeld()
        throw error
      } finally {
        heldLock = undefined
        queryTracker = undefined
        completeRecovery = undefined
        await lock.release()
        interruptLock.released = !lock.releaseFailed
      }
    } finally {
      await heartbeatDb?.close()
    }
  }
  // --abandon and --mark-(not-)applied only change the journal and reject
  // --table, so they do not read snapshot.json: a conflicted snapshot cannot block them.
  const snapshot = abandonTarget === undefined && markTarget === undefined
    ? await readSnapshot(metaDir, { indexGranularity: configuredIndexGranularity(config) })
    : null
  const tableScope = resolveTableScope(tableSelector, tableKeysFromDefinitions(snapshot?.definitions ?? []))
  const mode: MigrateMode = executeRequested ? 'execute' : 'plan'

  await pluginRuntime.runOnConfigLoaded({
    command: 'migrate',
    config,
    configPath,
    tableScope,
    flags,
  })

  await mkdir(migrationsDir, { recursive: true })
  const files = await listMigrations(migrationsDir)
  if (retryTarget !== undefined && !files.includes(retryTarget)) {
    throw new MigrateError(
      'migration_not_found',
      `--retry: no migration file named ${retryTarget} in ${migrationsDir}. To reset the journal state of a migration whose file was deleted, use chkit migrate --abandon ${retryTarget}.`,
    )
  }
  // Reading the journal can upgrade its schema, a write (#790).
  if (executeRequested) await assertInsertSettingsChangeable(rawDb, flagSettings, urlSettings)
  const journal = await journalStore.readJournal()
  const appliedNames = new Set(journal.applied.map((entry) => entry.name))
  const pendingAll = files.filter((file) => !appliedNames.has(file))
  debug('migrate', `migrations: total=${files.length}, applied=${journal.applied.length}, pending=${pendingAll.length}`)

  return {
    jsonMode,
    executeRequested,
    allowDestructive,
    settings,
    mode,
    migrationsDir,
    metaDir,
    db,
    journalStore,
    config,
    flags,
    pluginRuntime,
    tableScope,
    journal,
    files,
    appliedNames,
    pendingAll,
    retryTarget,
    abandonTarget,
    markTarget,
    withLock,
    cancelQueries,
    assertRecoveryClear: async () => { await checkRecoveryClear(await journalStore.lockTarget()) },
    queryTracker: () => queryTracker,
    signal: interrupt.signal,
    locklessBootstrap: () => locklessBootstrap,
    completeRecovery: async () => { await completeRecovery?.() },
  }
}

/**
 * --abandon <migration>: reset the journal state of a failed migration so the
 * next apply runs it from statement 1. Without --apply it only previews, like
 * the rest of migrate, or asks first in an interactive terminal. Runs before
 * every other gate and applies nothing.
 */
export async function runAbandon(
  ctx: AbandonContext,
  migration: string,
  prompt: AbandonPrompt = TERMINAL_PROMPT,
): Promise<number> {
  const { jsonMode, executeRequested, journalStore, tableScope } = ctx
  const state = await readAbandonableState({ migration, appliedNames: ctx.appliedNames }, { journalStore })
  const report = abandonReport(state)
  const textInput = {
    fileExists: ctx.files.includes(migration),
    snapshotFile: relative(process.cwd(), join(ctx.metaDir, 'snapshot.json')),
  }

  if (!executeRequested) {
    if (jsonMode) {
      emitAbandonJson({ mode: 'plan', scope: tableScope, abandon: report })
      return 0
    }
    renderAbandonText(report, { ...textInput, performed: false })
    if (!prompt.isInteractive()) {
      renderAbandonPlanOnlyNotice()
      return 0
    }
    if (!(await prompt.confirm(migration))) {
      console.log('Abandon cancelled by user.')
      return 0
    }
    await abandonUnderLock(ctx, migration, state)
    console.log(`Abandoned in-progress migration ${migration}.`)
    return 0
  }

  await abandonUnderLock(ctx, migration, state)
  if (jsonMode) {
    emitAbandonJson({ mode: 'execute', scope: tableScope, abandon: report })
    return 0
  }
  renderAbandonText(report, { ...textInput, performed: true })
  return 0
}

/**
 * Resets the state the user saw, holding the migrate lock, so --abandon
 * never rewrites a migration that a running apply is recording (#716).
 */
async function abandonUnderLock(ctx: AbandonContext, migration: string, state: MigrationRowState): Promise<void> {
  const { journalStore, appliedNames } = ctx
  const withLock = ctx.withLock ?? ((fn) => fn())
  await withLock(async () => {
    const current = await readAbandonableState({ migration, appliedNames }, { journalStore })
    if (current.appliedAt !== state.appliedAt) {
      throw journalChangedError(`the journal state of ${migration} is no longer the one shown`)
    }
    await abandonMigrationState(current, { journalStore })
  }, { abandon: migration })
}

/**
 * --mark-applied / --mark-not-applied <migration>: record the operator's
 * outcome for the one statement that stopped with async_outcome_unknown, so
 * the next apply continues from it without running the statements the journal
 * records as completed again. Refuses while that attempt runs on any replica.
 * Without --apply it only previews. Runs before every other gate and applies nothing.
 */
async function runMarkOutcome(
  ctx: Pick<MigrateContext, 'jsonMode' | 'executeRequested' | 'journalStore' | 'tableScope' | 'appliedNames' | 'db' | 'withLock' | 'files' | 'migrationsDir'>,
  target: MarkTarget,
): Promise<number> {
  const flag = target.outcome === 'applied' ? 'mark-applied' : 'mark-not-applied'
  const log = ctx.jsonMode ? (line: string) => console.error(line) : (line: string) => console.log(line)
  const deps = { db: ctx.db, journalStore: ctx.journalStore, log }
  const statements = ctx.files.includes(target.migration)
    ? extractExecutableStatements(await readFile(join(ctx.migrationsDir, target.migration), 'utf8'))
    : []
  const sqlByFingerprint = new Map(statements.map((statement) => [statementFingerprint(statement), statement]))
  const input = { migration: target.migration, appliedNames: ctx.appliedNames, flag, sqlByFingerprint }
  const shown = await readStoppedStatement(input, deps)
  const report = markReport(target, shown.op)
  if (ctx.executeRequested) {
    await ctx.withLock(() => markUnderLock(target, shown, input, deps))
  }
  if (ctx.jsonMode) {
    emitJson('migrate', { mode: ctx.executeRequested ? 'execute' : 'plan', scope: ctx.tableScope, mark: report })
    return 0
  }
  renderMarkText(report, ctx.executeRequested)
  return 0
}

/** Gate 1: block when applied migrations no longer match their recorded checksum. */
async function runChecksumGate(ctx: MigrateContext): Promise<number | undefined> {
  const { migrationsDir, journal, jsonMode, mode, tableScope } = ctx
  const checksumMismatches = await findChecksumMismatches(migrationsDir, journal)
  if (checksumMismatches.length === 0) return undefined

  debug('migrate', `checksum mismatches: ${checksumMismatches.map((m) => m.name).join(', ')}`)
  if (jsonMode) {
    emitChecksumMismatchJson({ mode, scope: tableScope, checksumMismatches })
    return 1
  }
  throw new Error(
    `Checksum mismatch detected on applied migrations: ${checksumMismatches.map((item) => item.name).join(', ')}`,
  )
}

/**
 * Filter the pending set by table scope, find the files without statements,
 * and resolve --retry, before any gate runs. --retry is resolved even when
 * nothing is pending, so every run reports what it did.
 */
async function resolvePendingPlan(ctx: MigrateContext): Promise<PendingPlan> {
  const { migrationsDir, retryTarget, journalStore, appliedNames, pluginRuntime } = ctx
  const scope = await resolvePendingScope(ctx)
  const { emptyMigrations, schemaWarnings } = await inspectPendingSql(migrationsDir, scope.pending)
  schemaWarnings.push(...await lostClauseWarnings(migrationsDir, scope.pending, ctx.config.clickhouse?.database, ctx.db, journalStore))
  const pluginsRewriteStatements = pluginRuntime.plugins.some((item) => item.plugin.hooks?.onBeforeApply !== undefined)
  const retry =
    retryTarget === undefined
      ? undefined
      : await resolveRetry(
          {
            migration: retryTarget,
            migrationsDir,
            pending: scope.pending,
            emptyMigrations,
            appliedNames,
            pluginsRewriteStatements,
          },
          { journalStore },
        )
  return { ...scope, emptyMigrations, schemaWarnings: schemaWarnings.length ? schemaWarnings : undefined, retry }
}

/** Resolve the table scope and filter the pending set by it. */
async function resolvePendingScope(ctx: MigrateContext): Promise<ScopeResolution> {
  const { tableScope, migrationsDir, pendingAll } = ctx
  if (!tableScope.enabled) return { noScopeMatch: false, pending: pendingAll, undeterminedScope: [] }
  if (tableScope.matchCount === 0) return { noScopeMatch: true, pending: [], undeterminedScope: [] }
  const scoped = await filterPendingByScope(migrationsDir, pendingAll, new Set(tableScope.matchedTables))
  return { noScopeMatch: false, pending: scoped.inScope, undeterminedScope: scoped.undetermined }
}

/** Nothing to apply: say why, with what --retry did. */
export async function renderNothingPending(ctx: Pick<MigrateContext, 'jsonMode' | 'mode' | 'tableScope' | 'completeRecovery'>, plan: Pick<PendingPlan, 'noScopeMatch' | 'retry'>): Promise<number> {
  await ctx.completeRecovery?.()
  const { jsonMode, mode, tableScope } = ctx
  const input = { jsonMode, mode, scope: tableScope, retry: plan.retry }
  if (plan.noScopeMatch) emitNoScopeMatch(input)
  else emitNoPending(input)
  return 0
}

/** Render the pending plan (JSON early-return in plan mode, text otherwise). */
async function renderPlan(ctx: MigrateContext, plan: PendingPlan): Promise<number | undefined> {
  const { jsonMode, executeRequested, mode, tableScope, migrationsDir } = ctx

  if (jsonMode && !executeRequested) {
    emitPlanJson({ mode, scope: tableScope, ...plan })
    return 0
  }

  if (!jsonMode) {
    await renderPlanText({ migrationsDir, scope: tableScope, ...plan })
  }
  if (plan.schemaWarnings) {
    renderSchemaWarnings(plan.schemaWarnings, jsonMode ? console.error : console.log)
  }

  return undefined
}

/** Gate: refuse to apply pending files without executable statements; a plan-only run just warns. */
function runEmptyMigrationGate(ctx: MigrateContext, { emptyMigrations, schemaWarnings }: PendingPlan): number | undefined {
  const { executeRequested, jsonMode, mode, tableScope } = ctx
  if (emptyMigrations.length === 0) return undefined
  // A JSON plan already returned from renderPlan, so jsonMode here means --apply.
  const applyPossible = executeRequested || (!jsonMode && !isBackgroundOrCI())
  if (!applyPossible) return undefined
  if (jsonMode) {
    emitEmptyMigrationsBlockedJson({ mode, scope: tableScope, emptyMigrations, schemaWarnings })
    return 1
  }
  throw emptyMigrationsError(emptyMigrations)
}

/**
 * Gate: refuse to apply when a pending file marks a statement other than a
 * SELECT `mode=barrier` (#634), before any migration runs; a plan-only run
 * does not check.
 */
async function runBarrierGate(ctx: MigrateContext, pending: string[]): Promise<void> {
  const { executeRequested, jsonMode, migrationsDir } = ctx
  const applyPossible = executeRequested || (!jsonMode && !isBackgroundOrCI())
  if (!applyPossible) return
  const barriers = await findPendingNonSelectBarriers(migrationsDir, pending)
  if (barriers.length > 0) throw nonSelectBarrierError(barriers)
}

/** Gate 2: in plan mode, stop unless the user confirms an interactive apply. */
async function runConfirmGate(ctx: MigrateContext): Promise<number | undefined> {
  const { executeRequested, jsonMode } = ctx
  if (executeRequested) return undefined

  if (isBackgroundOrCI() || jsonMode) {
    if (!jsonMode) renderPlanOnlyNotice()
    return 0
  }

  const confirmed = await confirmApply()
  if (!confirmed) {
    console.log('Migration apply cancelled by user.')
    return 0
  }
  return undefined
}

/** Gate 3: block destructive migrations unless allowed, confirmed, or forced. */
async function runDestructiveGate(ctx: MigrateContext, { pending, schemaWarnings }: PendingPlan): Promise<number | undefined> {
  const { migrationsDir, allowDestructive, config, jsonMode, tableScope } = ctx
  const destructive = await scanDestructive(migrationsDir, pending)
  const destructiveAllowed = allowDestructive || config.safety?.allowDestructive === true

  if (destructive.migrations.length > 0 && !destructiveAllowed) {
    const error =
      'Blocked destructive migration execution. Re-run with --allow-destructive or set safety.allowDestructive=true after review.'
    if (jsonMode) {
      emitDestructiveBlockedJson({ scope: tableScope, error, destructive, schemaWarnings })
      return 3
    }

    if (isBackgroundOrCI()) {
      printDestructiveOperationDetails(destructive.operations)
      console.error(
        `${error}\nDestructive migrations: ${destructive.migrations.join(', ')}\n` +
          'Non-interactive run detected. Pass --allow-destructive to proceed.',
      )
      return 3
    }

    const confirmed = await confirmDestructiveExecution(destructive.operations)
    if (!confirmed) {
      console.error(
        `Destructive migration cancelled by user.\nDestructive migrations: ${destructive.migrations.join(', ')}`,
      )
      return 3
    }
  }

  return undefined
}

/**
 * Apply each pending migration holding the migrate lock (#716), journal it,
 * and emit the final summary.
 */
async function applyPending(ctx: MigrateContext, plan: PendingPlan): Promise<number> {
  return await ctx.withLock(async () => await applyPlan(ctx, await replanUnderLock(ctx, plan)), { selectedFiles: plan.pending })
}

/**
 * The plan again, from the journal as it is now that this run holds the
 * lock: a run that held it meanwhile may have applied some of the pending
 * migrations, which this run then skips. Anything the plan the user saw does
 * not cover stops the run.
 */
async function replanUnderLock(ctx: MigrateContext, plan: PendingPlan): Promise<PendingPlan> {
  const journal = await ctx.journalStore.readJournal()
  const appliedNames = new Set(journal.applied.map((entry) => entry.name))
  const mismatches = await findChecksumMismatches(ctx.migrationsDir, journal)
  if (mismatches.length > 0) {
    throw journalChangedError(`the journal now records ${mismatches.map((item) => item.name).join(', ')} with another checksum`)
  }
  const current = await resolvePendingPlan({
    ...ctx,
    journal,
    appliedNames,
    pendingAll: ctx.files.filter((file) => !appliedNames.has(file)),
  })
  const added = current.pending.filter((file) => !plan.pending.includes(file))
  if (added.length > 0) throw journalChangedError(`${added.join(', ')} became pending`)
  if (JSON.stringify(current.retry) !== JSON.stringify(plan.retry)) {
    throw journalChangedError(`--retry ${ctx.retryTarget} now resolves differently`)
  }
  const skipped = plan.pending.filter((file) => !current.pending.includes(file))
  if (skipped.length > 0) {
    const line = `Skipping ${skipped.join(', ')}: another migrate run applied ${skipped.length === 1 ? 'it' : 'them'} meanwhile.`
    if (ctx.jsonMode) console.error(line)
    else console.log(line)
  }
  return current
}

async function applyPlan(ctx: MigrateContext, plan: PendingPlan): Promise<number> {
  const { jsonMode, migrationsDir, db, journalStore, pluginRuntime, config, tableScope, flags, settings } = ctx
  const { pending, undeterminedScope, retry, schemaWarnings } = plan
  // Progress lines go to stderr in --json mode, so stdout stays one JSON document.
  const log = jsonMode ? (line: string) => console.error(line) : (line: string) => console.log(line)

  const appliedNow: MigrationJournalEntry[] = []
  for (const file of pending) {
    if (!jsonMode) await renderMigrationLog(migrationsDir, file)
    const entry = await applyMigration({
      db,
      journalStore,
      pluginRuntime,
      config,
      tableScope,
      flags,
      migrationsDir,
      file,
      settings,
      queryTracker: ctx.queryTracker(),
      locklessBootstrap: ctx.locklessBootstrap(),
      signal: ctx.signal,
      retry: retry?.action === 'resume' && retry.migration === file ? retry : undefined,
      log,
    })
    appliedNow.push(entry)
    if (!jsonMode) renderApplied(file)
  }

  await ctx.completeRecovery?.()
  if (jsonMode) {
    emitApplySummaryJson({ scope: tableScope, applied: appliedNow, undeterminedScope, retry, schemaWarnings })
    return 0
  }

  renderApplySummary()
  return 0
}
