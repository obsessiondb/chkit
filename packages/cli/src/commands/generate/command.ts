import { join } from 'node:path'
import { generateArtifacts, generateEmptyMigration } from '@chkit/codegen'
import {
  applyOnClusterToPlan,
  assertInitialLoadsSafe,
  validateQuotedWhitespaceChanges,
  assertSnapshotSettingKeys,
  sameInitialSelect,
  canonicalizeDefinitions,
  ChxValidationError,
  collectDefinitionWarnings,
  configuredIndexGranularity,
  engineName,
  splitTopLevelComma,
  planDiff,
  renameChangedColumns,
  type PlannedCutover,
  type SchemaDefinition,
  groupTypeChanges,
} from '@chkit/core'

import { defineFlags, typedFlags, type ChxPluginCommand } from '../../plugins.js'
import { resolveDirs } from '../../runtime/config.js'
import { GLOBAL_FLAGS, TABLE_FLAG } from '../../runtime/global-flags.js'
import { emitJson } from '../../runtime/json-output.js'
import { readSnapshot } from '../../runtime/migration-store.js'
import { loadSchemaDefinitionsWithHooks } from '../../runtime/schema-loader.js'
import { collectDataCopyWarnings, collectMigrationDataCopyWarnings } from '../../runtime/data-copy-warnings.js'
import { CLI_VERSION } from '../../runtime/version.js'
import {
  buildScopedSnapshotDefinitions,
  filterPlanByTableScope,
  includeRenamedTables,
  resolveTableScope,
  tableKeysFromDefinitions,
} from '../../runtime/table-scope.js'
import { detectExperimentalCodecWarnings } from './codec-warnings.js'
import { detectDictionaryPasswordWarnings } from './dictionary-password-warnings.js'
import {
  applyExplicitRenames,
  applySelectedRenameSuggestions,
  assertCliColumnMappingsResolvable,
  buildExplicitColumnRenameSuggestions,
} from './plan-pipeline.js'
import {
  assertCliDictionaryMappingsResolvable,
  assertCliTableMappingsResolvable,
  assertNoConflictingColumnMappings,
  assertNoConflictingObjectMappings,
  assertRenameEndpoints,
  collectSchemaRenameMappings,
  mergeColumnMappings,
  mergeObjectMappings,
  parseRenameColumnMappings,
  parseRenameDictionaryMappings,
  parseRenameTableMappings,
  remapOldDefinitions,
  resolveActiveRenames,
} from './rename-mappings.js'
import { emitGenerateApplyOutput, emitGenerateEmptyOutput, emitGeneratePlanOutput } from './output.js'
import { applyCutovers, carryRetainedDefinitions, resolveCutoverFlags, summarizeCutover } from './cutover.js'
import { debug } from '../../runtime/debug.js'

const GENERATE_FLAGS = defineFlags([
  TABLE_FLAG,
  { name: '--name', short: '-n', type: 'string', description: 'Migration name', placeholder: '<name>' },
  { name: '--migration-id', type: 'string', description: 'Override the default timestamp migration prefix', placeholder: '<id>' },
  { name: '--rename-table', type: 'string[]', description: 'Explicit table rename mapping', placeholder: '<mapping>' },
  { name: '--rename-column', type: 'string[]', description: 'Explicit column rename mapping', placeholder: '<mapping>' },
  { name: '--rename-dictionary', type: 'string[]', description: 'Explicit dictionary rename mapping', placeholder: '<mapping>' },
  { name: '--dryrun', type: 'boolean', description: 'Print plan without writing artifacts' },
  { name: '--empty', type: 'boolean', description: 'Scaffold a blank manual migration (no schema diff, snapshot untouched)' },
  { name: '--cutover', type: 'string[]', description: 'Cut a structural table change over without downtime, keyed by a unique key', placeholder: '<database.table=key>' },
  { name: '--cutover-copy', type: 'string', description: 'Where the cutover copies existing rows: migration (default) or backfill', placeholder: '<mode>' },
  { name: '--cutover-old', type: 'string', description: 'What happens to the pre-cutover table: keep (default, as <table>_previous) or drop', placeholder: '<mode>' },
  { name: '--drop-retained', type: 'string[]', description: 'Drop a table a cutover retained', placeholder: '<database.table>' },
] as const)

export const generateCommand: ChxPluginCommand = {
  name: 'generate',
  description: 'Generate migration artifacts from schema definitions',
  flags: GENERATE_FLAGS,
  run: cmdGenerate,
}

async function cmdGenerate(ctx: import('../../plugins.js').ChxPluginCommandContext): Promise<undefined | number> {
  const { flags, config, configPath, pluginRuntime } = ctx
  const dirs = resolveDirs(config)
  const f = typedFlags(flags, [...GLOBAL_FLAGS, ...GENERATE_FLAGS] as const)
  const migrationName = f['--name']
  const migrationId = f['--migration-id']
  const tableSelector = f['--table']
  const planMode = f['--dryrun'] === true
  const jsonMode = f['--json'] === true
  const emptyMode = f['--empty'] === true

  debug('generate', `flags: name=${migrationName ?? '(auto)'}, dryrun=${planMode}, json=${jsonMode}, empty=${emptyMode}`)

  // `--empty` scaffolds a blank manual migration: no schema diff, no plugin
  // pipeline, and the snapshot is left untouched. Short-circuit before any of
  // that machinery so the file is a pristine stub for hand-editing.
  if (emptyMode) {
    debug('generate', 'empty mode: scaffolding blank migration')
    const result = await generateEmptyMigration({
      migrationsDir: dirs.migrationsDir,
      migrationName,
      migrationId,
      cliVersion: CLI_VERSION,
    })
    emitGenerateEmptyOutput(result, jsonMode)
    return 0
  }

  const cutoverFlags = resolveCutoverFlags({
    cutover: f['--cutover'] ?? [],
    copy: f['--cutover-copy'],
    oldTable: f['--cutover-old'],
    dropRetained: f['--drop-retained'] ?? [],
  })
  const now = new Date()
  // What a MergeTree table that does not declare index_granularity gets.
  const indexGranularity = configuredIndexGranularity(config)

  const { migrationsDir, metaDir } = dirs
  const snapshotDefinitions = (await readSnapshot(metaDir, { indexGranularity }))?.definitions ?? []
  const cliTableMappings = parseRenameTableMappings(f['--rename-table'] ?? [])
  const pinned = remapOldDefinitions('table', snapshotDefinitions, cliTableMappings)
  const schemaDefinitions = await loadSchemaDefinitionsWithHooks(
    {
      command: 'generate', config, configPath, flags, jsonMode, tableSelector, pinned,
      resolveScope(loaded) {
        // Catch ambiguous renames before DESCRIBE, then validate the final plugin definitions below.
        const needsInference = loaded.some(def => def.kind === 'table' && def.inferredColumns && !def.columns.length)
        if (!tableSelector && !needsInference) return resolveTableScope(tableSelector, [])
        const mappings = mergeObjectMappings(collectSchemaRenameMappings(loaded).tableMappings, cliTableMappings)
        const scope = resolveTableScope(tableSelector, [
          ...tableKeysFromDefinitions(snapshotDefinitions), ...tableKeysFromDefinitions(loaded),
        ])
        const active = resolveActiveRenames('table', snapshotDefinitions, loaded, mappings, scope)
        if (needsInference) assertRenameEndpoints(snapshotDefinitions, loaded, active, scope)
        const matchedTables = [...includeRenamedTables(scope.matchedTables, active)]
        return { ...scope, matchedTables, matchCount: matchedTables.length }
      },
    },
    { pluginRuntime, pluginContext: ctx.pluginContext },
  )

  const renameColumnValues = f['--rename-column'] ?? []
  const renameDictionaryValues = f['--rename-dictionary'] ?? []
  const cliColumnMappings = parseRenameColumnMappings(renameColumnValues)
  const cliDictionaryMappings = parseRenameDictionaryMappings(renameDictionaryValues)
  const schemaMappings = collectSchemaRenameMappings(schemaDefinitions)
  const tableMappings = mergeObjectMappings(schemaMappings.tableMappings, cliTableMappings)
  const columnMappings = mergeColumnMappings(schemaMappings.columnMappings, cliColumnMappings)
  const dictionaryMappings = mergeObjectMappings(schemaMappings.dictionaryMappings, cliDictionaryMappings)

  try {
    for (const def of snapshotDefinitions) assertSnapshotSettingKeys(def, join(metaDir, 'snapshot.json'))
  } catch (error) {
    return reportValidationError(error, jsonMode)
  }
  // The schema went through the plugins' rewrites; a snapshot written before
  // a rewrite existed goes through it too, so it plans no change (#466).
  const previousDefinitions = await pluginRuntime.runOnSnapshotLoaded({
    command: 'generate',
    config,
    tableScope: resolveTableScope(tableSelector, tableKeysFromDefinitions(snapshotDefinitions)),
    flags,
    jsonMode,
    definitions: snapshotDefinitions,
  })
  const definitions = carryRetainedDefinitions({
    previousDefinitions,
    definitions: schemaDefinitions,
    dropRetained: f['--drop-retained'] ?? [],
  })
  const resolvedScope = resolveTableScope(tableSelector, [
    ...tableKeysFromDefinitions(previousDefinitions),
    ...tableKeysFromDefinitions(definitions),
  ])

  if (resolvedScope.enabled && resolvedScope.matchCount === 0) {
    if (jsonMode) {
      emitJson('generate', {
        scope: resolvedScope,
        mode: planMode ? 'plan' : 'apply',
        operationCount: 0,
        riskSummary: { safe: 0, caution: 0, danger: 0 },
        operations: [],
        renameSuggestions: [],
        warning: `No tables matched selector "${resolvedScope.selector ?? ''}".`,
      })
    } else {
      console.log(`No tables matched selector "${resolvedScope.selector ?? ''}". No changes planned.`)
    }
    return 0
  }

  assertNoConflictingObjectMappings('table', tableMappings)
  assertNoConflictingColumnMappings(columnMappings)
  assertNoConflictingObjectMappings('dictionary', dictionaryMappings)
  assertCliTableMappingsResolvable(cliTableMappings, previousDefinitions, definitions)
  assertCliDictionaryMappingsResolvable(cliDictionaryMappings, previousDefinitions, definitions)

  const activeTableMappings = resolveActiveRenames('table', previousDefinitions, definitions, tableMappings, resolvedScope)
  const activeDictionaryMappings = resolveActiveRenames('dictionary', previousDefinitions, definitions, dictionaryMappings, resolvedScope)
  const renames = [...activeTableMappings, ...activeDictionaryMappings]
  assertRenameEndpoints(previousDefinitions, definitions, renames, resolvedScope)
  const remappedPreviousDefinitions = remapOldDefinitions(
    'dictionary',
    remapOldDefinitions('table', previousDefinitions, activeTableMappings),
    activeDictionaryMappings
  )

  debug('generate', `previous snapshot: ${previousDefinitions.length} definitions, current: ${definitions.length} definitions`)

  const selected = includeRenamedTables(resolvedScope.matchedTables, activeTableMappings)
  const scopedDefinitions = resolvedScope.enabled
    ? buildScopedSnapshotDefinitions({
        previousDefinitions,
        nextDefinitions: definitions,
        matchedTables: selected,
      })
    : definitions
  let plan: ReturnType<typeof planDiff>
  try {
    plan = planDiff(remappedPreviousDefinitions, definitions, {
      indexGranularity, cluster: config.clickhouse?.cluster, deferInitialLoadValidation: true, deferTypeChangeGroups: true,
      renamed: new Map(renames.map((rename) => [
        `${rename.oldDatabase}.${rename.oldName}`, `${rename.kind}:${rename.newDatabase}.${rename.newName}`,
      ])),
    })
    const whitespaceIssues = validateQuotedWhitespaceChanges(remappedPreviousDefinitions, scopedDefinitions)
    if (whitespaceIssues.length) throw new ChxValidationError(whitespaceIssues)
  } catch (error) {
    return reportValidationError(error, jsonMode)
  }

  plan = applyExplicitRenames(plan, renames, definitions)
  assertCliColumnMappingsResolvable(cliColumnMappings, plan, definitions)
  const columnRenames = buildExplicitColumnRenameSuggestions(plan, columnMappings)
  const columnDefinitions = { previous: remappedPreviousDefinitions, next: definitions }
  try {
    plan = applySelectedRenameSuggestions(plan, columnRenames, columnDefinitions)
  } catch (error) {
    return reportValidationError(error, jsonMode)
  }
  plan = {
    ...plan,
    operations: groupTypeChanges(plan.operations, { previous: renameChangedColumns(columnDefinitions, columnRenames), next: definitions }),
  }

  plan = await pluginRuntime.runOnPlanCreated(
    {
      command: 'generate',
      config,
      tableScope: resolvedScope,
      flags,
    },
    plan
  )

  if (resolvedScope.enabled) {
    plan = filterPlanByTableScope(plan, selected).plan
  }

  try {
    assertInitialLoadsSafe(plan.operations, remappedPreviousDefinitions, scopedDefinitions, config.clickhouse?.cluster)
  } catch (error) {
    return reportValidationError(error, jsonMode)
  }

  // A cutover replaces the DROP + CREATE of a structural change with a
  // zero-downtime copy and swap. It runs after scope filtering, so a table
  // outside --table has no DROP + CREATE to replace.
  let cutovers: PlannedCutover[] = []
  if (cutoverFlags.requests.length > 0) {
    try {
      ;({ plan, cutovers } = applyCutovers({
        plan,
        previousDefinitions: remappedPreviousDefinitions,
        definitions,
        cutovers: cutoverFlags,
        cluster: config.clickhouse?.cluster,
        stamp: migrationStamp(now),
        indexGranularity,
      }))
    } catch (error) {
      return reportValidationError(error, jsonMode)
    }
  }
  const cutoverSummaries = cutovers.map(summarizeCutover)

  // Cluster mode: stamp `ON CLUSTER <name>` onto every DDL statement as a final
  // post-pass, after all plan transforms (renames, plugins, scope filtering).
  plan = applyOnClusterToPlan(plan, config.clickhouse?.cluster)

  const previousTables = new Map(remappedPreviousDefinitions
    .filter((def) => def.kind === 'table')
    .map((def) => [`${def.database}.${def.name}`, def]))
  const warnings = [
    ...databaseWarnings(previousDefinitions, scopedDefinitions),
    ...definitions.flatMap((def) => {
      if (def.kind !== 'table') return []
      const name = `${def.database}.${def.name}`
      if (resolvedScope.enabled && !selected.has(name)) return []
      const previous = previousTables.get(name)
      return previous && !sameInitialSelect(previous.as, def.as)
        ? [`${name}: the initial SELECT changed. This updates snapshot metadata without reloading rows or rewriting migrations.`]
        : []
    }),
    ...await collectMigrationDataCopyWarnings(migrationsDir),
    ...plan.operations.flatMap((op) => collectDataCopyWarnings(op.sql, op.key, op.type, op.mode)),
    // A plugin hook may leave definitions noncanonical; warn on what the planner sees, as chkit-py does.
    ...collectDefinitionWarnings(canonicalizeDefinitions(schemaDefinitions, { indexGranularity })).map((issue) => issue.message),
    ...detectDictionaryPasswordWarnings(plan),
    ...detectExperimentalCodecWarnings(plan),
    ...plan.operations.flatMap((operation) => operation.warning ? [operation.warning] : []),
  ]

  if (planMode) {
    emitGeneratePlanOutput(plan, jsonMode, resolvedScope, warnings, cutoverSummaries)
    return 0
  }

  // A keep-mode cutover leaves the old table as <table>_previous: record it so
  // drift, check and the next generate treat it as managed.
  const artifactDefinitions = [
    ...scopedDefinitions,
    ...cutovers.flatMap((cutover) => (cutover.retained ? [cutover.retained] : [])),
  ]

  debug('generate', `plan: ${plan.operations.length} operations — writing artifacts`)

  const result = await generateArtifacts({
    definitions: artifactDefinitions,
    migrationsDir,
    metaDir,
    migrationName,
    migrationId,
    plan,
    cliVersion: CLI_VERSION,
    now,
    indexGranularity,
  })

  const codegenPlugin = pluginRuntime.plugins.find((entry) => entry.plugin.manifest.name === 'codegen')
  const codegenRunOnGenerate = codegenPlugin ? codegenPlugin.options.runOnGenerate !== false : false
  if (codegenPlugin && codegenRunOnGenerate) {
    const codegenExitCode = await pluginRuntime.runPluginCommand('codegen', 'codegen', {
      config,
      configPath,
      jsonMode: false,
      tableScope: resolvedScope,
      args: [],
      flags: {},
      print() {},
    })
    if (codegenExitCode !== 0) {
      throw new Error(`Plugin "codegen" failed in generate integration with exit code ${codegenExitCode}.`)
    }
  }

  emitGenerateApplyOutput(result, artifactDefinitions, plan, jsonMode, resolvedScope, warnings, cutoverSummaries)
  return 0
}

function hasDatabaseCredentials(engine: string): boolean {
  const name = engineName(engine)
  const s3 = /^S3$/i.test(name)
  const backup = /^Backup$/i.test(name)
  if (!s3 && !backup && !/^((Materialized)?(MySQL|PostgreSQL)|Remote(Secure)?)$/i.test(name)) return false
  const open = engine.indexOf('(')
  if (open === -1) return false
  const args = splitTopLevelComma(engine.slice(open + 1, engine.lastIndexOf(')')))
  if (backup) return hasDatabaseCredentials(args[1] ?? '')
  if (args.some((arg) => /^(password|secret_access_key)\s*=/i.test(arg))) return true
  if (args.some((arg) => /^\w+\s*=/.test(arg))) return false
  if (s3 && /^'?NOSIGN'?$/i.test(args[1] ?? '')) return false
  const secret = args[s3 ? 2 : 3]
  return secret !== undefined && secret !== "''"
}

function databaseWarnings(previous: SchemaDefinition[], next: SchemaDefinition[]): string[] {
  const known = new Set(previous.map((def) => def.database))
  const before = new Map(previous.filter((def) => def.kind === 'database').map((def) => [def.name, def.engine]))
  const after = new Map(next.filter((def) => def.kind === 'database').map((def) => [def.name, def.engine]))
  const warnings: string[] = []
  for (const name of before.keys()) {
    if (!after.has(name)) warnings.push(`Removed declaration for database ${name}. The database will be kept.`)
  }
  for (const [name, engine] of after) {
    if (before.get(name) === engine) continue
    if (engine && hasDatabaseCredentials(engine)) {
      warnings.push(`Database ${name} contains inline credentials. The snapshot and any generated CREATE DATABASE SQL store them in plain text. Use a named collection instead.`)
    }
    if (known.has(name)) {
      warnings.push(`Database ${name} already exists in the snapshot. Changing its engine declaration does not change the database or earlier migrations. Check the target with chkit drift.`)
    }
  }
  return warnings
}

/** Prints a schema or cutover validation failure; rethrows anything else. */
function reportValidationError(error: unknown, jsonMode: boolean): number {
  if (!(error instanceof ChxValidationError)) throw error
  if (jsonMode) {
    emitJson('generate', {
      error: 'validation_failed',
      issues: error.issues,
    })
    return 1
  }
  const details = error.issues.map((issue) => `- [${issue.code}] ${issue.message}`).join('\n')
  throw new Error(`${error.message}\n${details}`)
}

/** The migration file's timestamp prefix, `YYYYMMDDHHMMSS`; names a cutover's temporary objects. */
function migrationStamp(now: Date): string {
  return now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
}
