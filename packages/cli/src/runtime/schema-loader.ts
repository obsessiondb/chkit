import process from 'node:process'

import { loadSchemaDefinitions as loadSchemaDefinitionsFromCore } from '@chkit/core/schema-loader'
import { configuredIndexGranularity, type CanonicalizeOptions, type ParsedFlags, type ResolvedChxConfig, type SchemaDefinition } from '@chkit/core'
import type { PluginContext, PluginRuntime, TableScope } from '../plugins.js'
import { debug } from './debug.js'
import { resolveTableScope, tableKeysFromDefinitions } from './table-scope.js'

export interface LoadSchemaDefinitionsWithHooksInput {
  command: string
  config: ResolvedChxConfig
  configPath: string
  flags: ParsedFlags
  jsonMode: boolean
  tableSelector?: string
  resolveScope?: (loaded: SchemaDefinition[]) => TableScope
  pinned?: SchemaDefinition[]
}

export async function loadSchemaDefinitionsWithHooks(
  input: LoadSchemaDefinitionsWithHooksInput,
  deps: { pluginRuntime: PluginRuntime; pluginContext: PluginContext },
): Promise<SchemaDefinition[]> {
  await deps.pluginRuntime.runOnConfigLoaded({
    command: input.command,
    config: input.config,
    configPath: input.configPath,
    tableScope: resolveTableScope(input.tableSelector, []),
    flags: input.flags,
  })

  const loaded = await loadSchemaDefinitions(input.config.schema, {
    indexGranularity: configuredIndexGranularity(input.config),
    pinned: input.pinned,
  })
  const scope = input.resolveScope?.(loaded) ?? resolveTableScope(input.tableSelector, tableKeysFromDefinitions(loaded))
  const retained: SchemaDefinition[] = []
  const definitions = loaded.flatMap((def): SchemaDefinition[] => {
    if (!scope.enabled || def.kind !== 'table' || !def.inferredColumns || def.columns.length > 0
      || scope.matchedTables.includes(`${def.database}.${def.name}`)) return [def]
    const previous = input.pinned?.find((entry) => entry.kind === 'table' && entry.database === def.database && entry.name === def.name)
    if (previous?.kind !== 'table') return []
    const raw = previous.inferredColumns
    if (!raw) {
      // These columns already went through the hooks, which must not run on them again.
      retained.push(structuredClone(previous))
      return []
    }
    def.inferredColumns = structuredClone(raw)
    def.columns = structuredClone(raw)
    return [def]
  })
  for (const def of definitions) {
    if (def.kind !== 'table' || !def.inferredColumns || def.columns.length > 0) continue
    const name = `${def.database}.${def.name}`
    if (!def.as) throw new Error(`${name}: columns: 'infer' requires an as query`)
    const advice = 'Use explicit columns to generate offline or with a new source table.'
    if (!deps.pluginContext.hasExecutor) {
      throw new Error(`${name}: columns: 'infer' requires a ClickHouse connection. ${advice}`)
    }
    try {
      const rows = await deps.pluginContext.executor.query<{ name: string; type: string }>(`DESCRIBE (${def.as}\n)`)
      if (!rows.length) throw new Error('DESCRIBE returned no columns')
      def.inferredColumns = rows.map(({ name, type }) => ({ name, type }))
      def.columns = structuredClone(def.inferredColumns)
    } catch (error) {
      throw new Error(`${name}: cannot infer columns with DESCRIBE. ${advice} ${error instanceof Error ? error.message : error}`, { cause: error })
    }
  }
  const rewritten = await deps.pluginRuntime.runOnSchemaLoaded({
    command: input.command,
    config: input.config,
    tableScope: scope,
    flags: input.flags,
    jsonMode: input.jsonMode,
    definitions,
  })
  return [...rewritten, ...retained]
}

export async function loadSchemaDefinitions(
  schemaGlobs: string | string[],
  options: CanonicalizeOptions & { pinned?: SchemaDefinition[] } = {},
): Promise<SchemaDefinition[]> {
  const globs = Array.isArray(schemaGlobs) ? schemaGlobs : [schemaGlobs]
  debug('schema', `loading definitions from globs: [${globs.join(', ')}] (cwd: ${process.cwd()})`)
  const definitions = await loadSchemaDefinitionsFromCore(schemaGlobs, { ...options, cwd: process.cwd() })
  debug('schema', `loaded ${definitions.length} schema definitions`)
  return definitions
}
