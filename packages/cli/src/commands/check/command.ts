import { mkdir } from 'node:fs/promises'

import { assertServerIndexGranularity } from '@chkit/clickhouse'
import { collectDefinitionWarnings, configuredIndexGranularity, relatedDefinitions } from '@chkit/core'

import { typedFlags, type ChxPluginCommand } from '../../plugins.js'
import { resolveDirs } from '../../runtime/config.js'
import { collectMigrationDataCopyWarnings } from '../../runtime/data-copy-warnings.js'
import { debug } from '../../runtime/debug.js'
import { GLOBAL_FLAGS, TABLE_FLAG } from '../../runtime/global-flags.js'
import { emitJson } from '../../runtime/json-output.js'
import { createJournalStore } from '../../runtime/journal-store.js'
import { findChecksumMismatches, listMigrations, readSnapshot } from '../../runtime/migration-store.js'
import { resolveTableScope, tableKeysFromDefinitions } from '../../runtime/table-scope.js'
import { buildDriftPayload } from '../drift/payload.js'
import {
  emitCheckJson,
  evaluateCheck,
  renderCheckText,
  reportViews,
  resolvePolicy,
  type CheckInputs,
} from './output.js'
import { checkViews } from './views.js'

const STRICT_FLAG = { name: '--strict', type: 'boolean', description: 'Enable all policy checks' } as const
const ONLY_VIEWS_FLAG = { name: '--only-views', type: 'boolean', description: 'Only try every view, whatever the config; skip all other checks' } as const

export const checkCommand: ChxPluginCommand = {
  name: 'check',
  description: 'Run policy checks for CI and release gates',
  flags: [TABLE_FLAG, STRICT_FLAG, ONLY_VIEWS_FLAG],
  async run(context): Promise<undefined | number> {
    const { flags, config, configPath, pluginRuntime, pluginContext } = context
    const f = typedFlags(flags, [...GLOBAL_FLAGS, TABLE_FLAG, STRICT_FLAG, ONLY_VIEWS_FLAG] as const)
    const strict = f['--strict'] === true
    const jsonMode = f['--json'] === true
    const tableSelector = f['--table']
    const { migrationsDir, metaDir } = resolveDirs(config)
    debug('check', `flags: strict=${strict}, json=${jsonMode}`)
    const onlyViews = f['--only-views'] === true
    if (onlyViews && tableSelector !== undefined) throw new Error('--only-views tries every view and cannot be combined with --table.')
    if (!onlyViews) await mkdir(migrationsDir, { recursive: true })

    if (!pluginContext.hasExecutor) {
      throw new Error('clickhouse config is required for check (journal is stored in ClickHouse)')
    }
    const db = pluginContext.executor
    if (onlyViews) {
      const snapshot = await readSnapshot(metaDir)
      if (!snapshot) throw new Error(`No snapshot in ${metaDir}, so there are no views to check. Run chkit generate first.`)
      const views = await checkViews(db, snapshot.definitions)
      if (views.notChecked[0]?.reason === 'settings_locked') throw new Error(views.notChecked[0].error)
      reportViews(views, jsonMode)
      return 0
    }
    const database = config.clickhouse?.database
    await assertServerIndexGranularity(db, configuredIndexGranularity(config))

    const journalStore = createJournalStore(db, config.clickhouse?.cluster)
    const files = await listMigrations(migrationsDir)
    const journal = await journalStore.readJournal()
    const databaseMissing = journalStore.databaseMissing
    const appliedNames = new Set(journal.applied.map((entry) => entry.name))
    const pending = files.filter((file) => !appliedNames.has(file))
    const checksumMismatches = await findChecksumMismatches(migrationsDir, journal)
    const snapshot = await readSnapshot(metaDir, { indexGranularity: configuredIndexGranularity(config) })
    const tableScope = resolveTableScope(tableSelector, tableKeysFromDefinitions(snapshot?.definitions ?? []))

    if (tableScope.enabled && tableScope.matchCount === 0) {
      const payload = {
        strict,
        ok: true,
        failedChecks: [],
        pendingCount: 0,
        checksumMismatchCount: 0,
        drifted: false,
        driftEvaluated: false,
        driftReasonCounts: {},
        driftReasonTotals: { total: 0, object: 0, table: 0 },
        plugins: {},
        scope: tableScope,
        warning: `No tables matched selector "${tableScope.selector ?? ''}".`,
      }
      if (jsonMode) {
        emitJson('check', payload)
      } else {
        console.log(`No tables matched selector "${tableScope.selector ?? ''}". Check is a no-op.`)
      }
      return 0
    }

    const drift = snapshot ? await buildDriftPayload(config, metaDir, snapshot, tableScope, db) : null
    const policy = resolvePolicy(strict, config.check)
    const views = policy.failOnBrokenViews && snapshot && !databaseMissing ? await checkViews(db, tableScope.enabled ? relatedDefinitions(snapshot.definitions, tableScope.matchedTables) : snapshot.definitions, { pending: pending.length > 0 }) : null

    await pluginRuntime.runOnConfigLoaded({
      command: 'check',
      config,
      configPath,
      tableScope,
      flags,
    })
    const pluginResults = await pluginRuntime.runOnCheck({
      command: 'check',
      config,
      configPath,
      jsonMode,
      tableScope,
      flags,
    })

    const inputs: CheckInputs = {
      strict,
      policy,
      pending,
      checksumMismatches,
      drift,
      views,
      pluginResults,
      tableScope,
      databaseMissing,
      database,
      warnings: [
        ...(drift?.warning ? [drift.warning] : []),
        ...(drift?.unmanagedClauses.length
          ? [`${drift.unmanagedClauses.length} live clause(s) have no schema field. Run chkit drift to list them.`]
          : []),
        ...collectDefinitionWarnings(snapshot?.definitions ?? []).map((issue) => issue.message),
        ...await collectMigrationDataCopyWarnings(migrationsDir, pending),
      ],
    }
    const result = evaluateCheck(inputs)

    debug(
      'check',
      `results: pending=${pending.length}, checksumMismatches=${checksumMismatches.length}, drift=${drift?.drifted ?? 'n/a'}, pluginChecks=${pluginResults.length}, failedChecks=[${result.failedChecks.join(', ')}]`,
    )

    if (jsonMode) {
      emitCheckJson(inputs, result)
      return 0
    }

    renderCheckText(inputs, result)
    if (pluginResults.length > 0) {
      await pluginRuntime.runOnCheckReport(pluginResults, (line) => {
        console.log(line)
      })
    }
    return 0
  },
}
