import { join } from 'node:path'

import {
  createSqlFormatter,
  isUnknownDatabaseError,
  listDictionaryDetails,
  listDatabaseEngines,
  listViewDetails,
  type ClickHouseExecutor,
  type SchemaObjectRef,
  type UnmanagedClause,
} from '@chkit/clickhouse'
import {
  compareCodePoints,
  configuredIndexGranularity,
  definitionKey,
  engineName,
  type ChxConfig,
  type DictionaryDefinition,
  type MaterializedViewDefinition,
  type Snapshot,
  type ViewDefinition,
} from '@chkit/core'

import { debug } from '../../runtime/debug.js'
import { loadTypeResolver } from './type-families.js'
import type { TableScope } from '../../runtime/table-scope.js'
import {
  collectDictionarySqlQueries,
  collectTableSqlFragments,
  collectViewSqlQueries,
  compareDictionaryShape,
  compareObjectComments,
  compareSchemaObjects,
  compareTableShape,
  compareViewShape,
  type ObjectDriftDetail,
  type SqlCanonicalizer,
  type TableDriftDetail,
} from './compare.js'

// A batch formats each distinct fragment once, even when several objects share it.
type FragmentOwners = Map<string, string[]>

function addFragments(batch: FragmentOwners, object: string, fragments: string[]) {
  for (const fragment of fragments) {
    const key = fragment.trim()
    const owners = batch.get(key)
    if (owners) owners.push(object)
    else batch.set(key, [object])
  }
}

/**
 * Build a canonicalizer for every SQL fragment across the compared tables,
 * views and dictionaries, one batched ClickHouse query per kind. Returns
 * undefined when there is nothing to canonicalize or ClickHouse can't format
 * (old server, offline) — the comparer then falls back to plain string
 * normalization.
 */
async function buildSqlCanonicalizer(
  db: ClickHouseExecutor,
  expressions: FragmentOwners,
  queries: FragmentOwners,
  storedQueryPairs: Array<readonly [string, string]>,
  unreadable: Set<string>
): Promise<SqlCanonicalizer | undefined> {
  if (!expressions.size && !queries.size) return undefined
  const onInvalidSQL = (batch: FragmentOwners) => (_error: Error, fragment: string) => {
    for (const object of batch.get(fragment) ?? []) unreadable.add(object)
  }

  try {
    const format = createSqlFormatter(db, (error) => {
      debug('drift', `function registry unavailable, keeping function names as written: ${String(error)}`)
    })
    // One after the other: the CLI's executor is bound to one HTTP session, and
    // ClickHouse rejects a second query while the session is busy.
    const expressionMap = await format([...expressions.keys()], { wrap: true, onInvalidSQL: onInvalidSQL(expressions) })
    const queryMap = await format([...queries.keys()], { wrap: false, storedQueryPairs, onInvalidSQL: onInvalidSQL(queries) })
    return {
      expression: (fragment) => expressionMap.get(fragment) ?? null,
      query: (fragment) => queryMap.get(fragment) ?? null,
    }
  } catch (error) {
    debug('drift', `sql canonicalization unavailable, using string comparison: ${String(error)}`)
    return undefined
  }
}

export interface DriftPayload {
  scope?: TableScope
  warning?: string
  snapshotFile: string
  expectedCount: number
  actualCount: number
  drifted: boolean
  databaseMissing?: boolean
  database?: string
  missing: string[]
  extra: string[]
  kindMismatches: Array<{ expected: string; actual: string; object: string }>
  objectDrift: ObjectDriftDetail[]
  tableDrift: TableDriftDetail[]
  /** Live clauses the schema has no field for. They never count as drift. */
  unmanagedClauses: UnmanagedClause[]
}

/**
 * Decide whether a schema has drifted. Objects that exist in ClickHouse but are
 * not in the schema (`extra_object` → `extraCount`) are NOT drift by default:
 * on a shared database every unmanaged table would otherwise break the CI gate.
 * Opt in with `check.failOnExtraObjects` to treat them as drift (e.g. when chkit
 * owns the whole database).
 */
export function computeDrifted(input: {
  missingCount: number
  kindMismatchCount: number
  tableDriftCount: number
  viewDriftCount: number
  extraCount: number
  failOnExtraObjects: boolean
}): boolean {
  return (
    input.missingCount > 0 ||
    input.kindMismatchCount > 0 ||
    input.tableDriftCount > 0 ||
    input.viewDriftCount > 0 ||
    (input.failOnExtraObjects && input.extraCount > 0)
  )
}

// A declaration manages the database itself, not objects mirrored from another catalog.
const MIRRORED_DATABASE_ENGINES = new Set([
  'MySQL', 'PostgreSQL', 'MaterializedMySQL', 'MaterializedPostgreSQL',
  'SQLite', 'Dictionary', 'Cluster', 'Remote', 'RemoteSecure',
  'Backup', 'Overlay', 'Filesystem', 'HDFS', 'S3', 'URL', 'DataLakeCatalog',
])

export async function buildDriftPayload(
  config: ChxConfig,
  metaDir: string,
  snapshot: Snapshot,
  scope?: TableScope,
  executor?: ClickHouseExecutor
): Promise<DriftPayload> {
  const selectedTables =
    scope?.enabled && scope.matchCount > 0 ? new Set(scope.matchedTables) : undefined
  if (!executor) throw new Error('clickhouse config is required for drift checks')
  const db = executor

  debug('drift', `building drift payload — expected: ${snapshot.definitions.length} definitions`)
  const selectedDatabases = selectedTables && new Set([...selectedTables].map((key) => key.split('.')[0]))
  const expected = snapshot.definitions.filter((def) => {
    if (def.kind === 'database') return !selectedDatabases || selectedDatabases.has(def.name)
    return !selectedTables || def.kind !== 'table' || selectedTables.has(`${def.database}.${def.name}`)
  })
  const declarations = expected.filter((def) => def.kind === 'database')
  const expectedObjects = expected.filter((def) => def.kind !== 'database')
  const expectedDatabases = new Set(expectedObjects.map((def) => def.database))
  let liveDatabases: Map<string, string>
  let actualObjects: SchemaObjectRef[]
  try {
    liveDatabases = await listDatabaseEngines(db, declarations.map((def) => def.name))
    for (const [name, engine] of liveDatabases) {
      if (!MIRRORED_DATABASE_ENGINES.has(engine)) expectedDatabases.add(name)
    }
    actualObjects = expectedDatabases.size ? await db.listSchemaObjects([...expectedDatabases]) : []
  } catch (error) {
    if (isUnknownDatabaseError(error)) {
      const allExpected = expected.map((def) => def.kind === 'database' ? definitionKey(def) : `${def.database}.${def.name}`)
      return {
        scope,
        snapshotFile: join(metaDir, 'snapshot.json'),
        expectedCount: allExpected.length,
        actualCount: 0,
        drifted: allExpected.length > 0,
        databaseMissing: true,
        database: config.clickhouse?.database,
        missing: allExpected,
        extra: [],
        kindMismatches: [],
        objectDrift: [],
        tableDrift: [],
        unmanagedClauses: [],
      }
    }
    throw error
  }
  const actualInScope = actualObjects.filter((item) => expectedDatabases.has(item.database))

  const { missing, extra, kindMismatches, objectDrift } = compareSchemaObjects(
    expectedObjects,
    actualInScope
  )

  const databaseDrift: ObjectDriftDetail[] = []
  for (const declaration of declarations) {
    const object = definitionKey(declaration)
    const actual = liveDatabases.get(declaration.name)
    if (!actual) {
      missing.push(object)
      objectDrift.push({ code: 'missing_object', object })
    } else if (declaration.engine && engineName(declaration.engine) !== actual) {
      databaseDrift.push({ code: 'database_engine_mismatch', object, expected: engineName(declaration.engine), actual })
    }
  }

  const expressions: FragmentOwners = new Map()
  const queries: FragmentOwners = new Map()
  const storedQueryPairs: Array<readonly [string, string]> = []
  const managed = new Set(expectedObjects.map((def) => `${def.database}.${def.name}`))
  const expectedTables = expectedObjects.filter((def) => def.kind === 'table')
  const expectedTableMap = new Map(
    expectedTables.map((table) => [`${table.database}.${table.name}`, table])
  )
  const actualTables = expectedTables.length ? await db.listTableDetails([...expectedDatabases], managed) : []
  const ambiguous = new Set<string>()
  const pairs = actualTables.flatMap((actual) => {
    const object = `${actual.database}.${actual.name}`
    const expected = expectedTableMap.get(object)
    if (!expected) return []
    for (const field of actual.ambiguousKeys ?? []) ambiguous.add(`${object}.${field}`)
    const fragments = collectTableSqlFragments(expected, actual)
    addFragments(expressions, object, fragments.expressions)
    addFragments(queries, object, fragments.queries)
    return [{ expected, actual }]
  })
  const expectedViewMap = new Map(
    snapshot.definitions
      .filter(
        (def): def is ViewDefinition | MaterializedViewDefinition =>
          def.kind === 'view' || def.kind === 'materialized_view'
      )
      .map((def) => [`${def.kind}:${def.database}.${def.name}`, def])
  )
  const actualViews = expectedViewMap.size > 0 ? await listViewDetails(db, [...expectedDatabases], managed) : []
  const viewPairs = actualViews.flatMap((actual) => {
    const object = `${actual.database}.${actual.name}`
    const expected = expectedViewMap.get(`${actual.kind}:${object}`)
    if (!expected) return []
    const fragments = collectViewSqlQueries(expected, actual)
    addFragments(queries, object, fragments)
    if (fragments.length) storedQueryPairs.push(fragments)
    return [{ expected, actual, queries: fragments }]
  })
  const expectedDictionaryMap = new Map(
    snapshot.definitions
      .filter((def): def is DictionaryDefinition => def.kind === 'dictionary')
      .map((def) => [`${def.database}.${def.name}`, def])
  )
  const actualDictionaries =
    expectedDictionaryMap.size > 0 ? await listDictionaryDetails(db, [...expectedDatabases], managed) : []
  const dictionaryPairs = actualDictionaries.flatMap((actual) => {
    const object = `${actual.database}.${actual.name}`
    const expected = expectedDictionaryMap.get(object)
    if (!expected) return []
    const sql = collectDictionarySqlQueries(expected, actual)
    if (sql) addFragments(queries, object, [sql.expected, sql.actual])
    return [{ expected, queries: sql }]
  })
  // Unqualified names in a view's query resolve to the session database.
  const currentDatabase =
    viewPairs.length > 0
      ? (await db.query<{ database: string }>('SELECT currentDatabase() AS database'))[0]?.database
      : undefined
  const unreadable = new Set<string>()
  const canonicalizer = await buildSqlCanonicalizer(db, expressions, queries, storedQueryPairs, unreadable)
  let warning: string | undefined
  const resolveType = pairs.length ? await loadTypeResolver(db, actualTables).catch((error: unknown) => {
    debug('drift', `type family registry unavailable: ${String(error)}`)
    warning = 'Could not read system.data_type_families. Equivalent type aliases may report column drift.'
    return undefined
  }) : undefined
  const tableDrift = pairs
    .map(({ expected, actual }) => compareTableShape(expected, actual, canonicalizer, configuredIndexGranularity(config), resolveType))
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => compareCodePoints(a.table, b.table))
  const objectShapeDrift = [
    ...databaseDrift,
    ...viewPairs.flatMap(({ expected, actual, queries }) =>
      compareViewShape(expected, actual, currentDatabase ?? '', canonicalizer, queries)
    ),
    ...dictionaryPairs.flatMap(({ expected, queries }) => compareDictionaryShape(expected, queries, canonicalizer)),
    ...compareObjectComments(expectedObjects, actualInScope),
  ].sort((a, b) => compareCodePoints(a.object, b.object))
  const objectDriftWithViews = [...objectDrift, ...objectShapeDrift]

  debug('drift', `comparison: missing=${missing.length}, extra=${extra.length}, kindMismatches=${kindMismatches.length}, objectDrift=${objectDrift.length}, tableDrift=${tableDrift.length}, viewDrift=${objectShapeDrift.length}`)

  for (const [affected, reason] of [
    [ambiguous, 'ClickHouse omitted quotes around ambiguous key columns'],
    [unreadable, 'invalid UTF-8 outside a single-quoted literal'],
  ] as const) {
    if (!affected.size) continue
    const names = [...affected].slice(0, 5).map((name) => name.length > 80 ? `${name.slice(0, 80)}…` : name)
    const more = affected.size - names.length
    const message = `Cannot compare ${names.join(', ')}${more ? ` and ${more} more` : ''}: ${reason}.`
    warning = [message, warning].filter(Boolean).join(' ')
  }
  const drifted = ambiguous.size > 0 || unreadable.size > 0 || computeDrifted({
    missingCount: missing.length,
    kindMismatchCount: kindMismatches.length,
    tableDriftCount: tableDrift.length,
    viewDriftCount: objectShapeDrift.length,
    extraCount: extra.length,
    failOnExtraObjects: config.check?.failOnExtraObjects === true,
  })
  return {
    scope,
    snapshotFile: join(metaDir, 'snapshot.json'),
    expectedCount: expected.length,
    actualCount: actualInScope.length + liveDatabases.size,
    drifted,
    ...(warning && { warning }),
    missing,
    extra,
    kindMismatches,
    objectDrift: objectDriftWithViews,
    tableDrift,
    unmanagedClauses: [...pairs, ...viewPairs]
      .flatMap(({ actual }) => actual.unmanagedClauses ?? [])
      .sort((a, b) => compareCodePoints(a.object, b.object)),
  }
}
