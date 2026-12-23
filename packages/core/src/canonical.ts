import type {
  ColumnDefinition,
  DictionaryAttribute,
  DictionaryDefinition,
  MaterializedViewDefinition,
  MaterializedViewRefresh,
  SchemaDefinition,
  SkipIndexDefinition,
  TableDefinition,
  ViewDefinition,
} from './model.js'
import { engineName } from './engine.js'
import { normalizeKeyColumns } from './key-clause.js'
import { database, isSchemaDefinition } from './model.js'
import { canonicalizeCodec } from './codec.js'
import { canonicalizeConstraint } from './constraint.js'
import { canonicalizeColumnDefault } from './column-default.js'
import { canonicalizeProjection } from './projection.js'
import { withDefaultIndexGranularity, withoutAutoMinmaxIndexes } from './table-settings.js'
import { canonicalizeTextIndex } from './text-index.js'
import { stripWrappingParens } from './sql-scan.js'
import { normalizeEngine, normalizeSQLFragment } from './sql-normalizer.js'
import { canonicalizeVectorIndex } from './vector-index.js'
import { compareCodePoints } from './order.js'

export interface CanonicalizeOptions {
  /**
   * The `index_granularity` a MergeTree table that does not declare it gets:
   * the server's MergeTree default, `clickhouse.indexGranularity` (8192 when
   * unset).
   */
  indexGranularity?: number
}

function sortByName<T extends { name: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => compareCodePoints(a.name, b.name))
}

function sortKind(kind: SchemaDefinition['kind']): number {
  if (kind === 'database') return -1
  if (kind === 'table') return 0
  if (kind === 'view') return 1
  if (kind === 'materialized_view') return 2
  return 3
}

// An empty comment is no comment: ClickHouse stores both as ''.
function canonicalizeComment(comment: string | undefined): string | undefined {
  return comment?.trim() || undefined
}

function canonicalizeColumn(column: ColumnDefinition): ColumnDefinition {
  const { defaultKind, ...rest } = column
  return {
    ...rest,
    defaultKind: defaultKind === 'DEFAULT' ? undefined : defaultKind,
    name: column.name.trim(),
    renamedFrom: column.renamedFrom?.trim(),
    type: typeof column.type === 'string' ? column.type.trim() : column.type,
    comment: canonicalizeComment(column.comment),
    codec: column.codec ? canonicalizeCodec(column.codec) : undefined,
    // `{ expression }` becomes the legacy `fn:` string, so snapshots, plans,
    // drift and chkit-py share one representation (#234). A column without a
    // default gains no key, and an overwritten key keeps the position the
    // spread gave it, so JSON-based column comparisons are unchanged.
    ...(column.default !== undefined ? { default: canonicalizeColumnDefault(column.default) } : {}),
  }
}

function canonicalizeIndex(index: SkipIndexDefinition): SkipIndexDefinition {
  if (index.type === 'text') return canonicalizeTextIndex(index)
  if (index.type === 'vector_similarity') return canonicalizeVectorIndex(index)
  if (index.type === 'raw') {
    return { ...index, expression: normalizeSQLFragment(index.expression), rawType: normalizeSQLFragment(index.rawType) }
  }
  return {
    ...index,
    expression: normalizeSQLFragment(index.expression),
  }
}

// A clause that is only comments is no clause: `ttl: '-- ts + INTERVAL 1 DAY'`
// must render `REMOVE TTL`, not `MODIFY TTL ;`.
function normalizeOptionalClause(value: string | undefined): string | undefined {
  if (!value) return undefined
  return normalizeSQLFragment(value) || undefined
}

export function normalizeSamplingExpression(value: string, columns: ReadonlySet<string>): string {
  if (columns.has(value.trim())) return value.trim()
  let sql = normalizeSQLFragment(value, { escapeQuotedWhitespace: true })
  for (let inner = stripWrappingParens(sql); inner !== sql; inner = stripWrappingParens(sql)) sql = inner
  return sql
}

function canonicalizeTable(def: TableDefinition, options: CanonicalizeOptions): TableDefinition {
  const declaredSettings = withDefaultIndexGranularity(def.engine, def.settings, options.indexGranularity)
  const settings = declaredSettings
    ? Object.fromEntries(
        Object.entries(declaredSettings).sort(([a], [b]) => compareCodePoints(a, b))
      )
    : undefined

  const declaredIndexes = withoutAutoMinmaxIndexes(def.indexes, settings)
  const indexes = declaredIndexes ? sortByName(declaredIndexes).map(canonicalizeIndex) : undefined
  const projections = def.projections
    ? sortByName(def.projections).map(canonicalizeProjection)
    : undefined
  const constraints = def.constraints
    ? sortByName(def.constraints).map(canonicalizeConstraint)
    : undefined

  // An inferred name may itself contain a comma. Split key lists only once the columns are known.
  const pending = def.inferredColumns && !def.columns.length
  const columnNames = new Set(def.columns.map((column) => column.name.trim()))
  const orderBy = pending ? def.orderBy : normalizeKeyColumns(def.orderBy, columnNames)
  // ClickHouse derives the primary key from ORDER BY when PRIMARY KEY is
  // omitted. Mirror that so a table with `orderBy` but no `primaryKey` is
  // valid instead of crashing on `undefined.flatMap`.
  const primaryKey = pending ? def.primaryKey : normalizeKeyColumns(def.primaryKey, columnNames)

  return {
    ...def,
    database: def.database.trim(),
    name: def.name.trim(),
    renamedFrom: def.renamedFrom
      ? {
          database: def.renamedFrom.database?.trim(),
          name: def.renamedFrom.name.trim(),
        }
      : undefined,
    engine: normalizeEngine(def.engine),
    columns: def.columns.map(canonicalizeColumn),
    primaryKey: primaryKey.length > 0 ? primaryKey : orderBy,
    orderBy,
    uniqueKey: def.uniqueKey && !pending ? normalizeKeyColumns(def.uniqueKey, columnNames) : def.uniqueKey,
    sampleBy: pending || def.sampleBy === undefined ? def.sampleBy : normalizeSamplingExpression(def.sampleBy, columnNames),
    partitionBy: normalizeOptionalClause(def.partitionBy),
    ttl: normalizeOptionalClause(def.ttl),
    settings,
    indexes,
    projections,
    constraints,
    comment: canonicalizeComment(def.comment),
  }
}

function canonicalizeView(def: ViewDefinition): ViewDefinition {
  return {
    ...def,
    database: def.database.trim(),
    name: def.name.trim(),
    as: normalizeSQLFragment(def.as),
    comment: canonicalizeComment(def.comment),
  }
}

const INTERVAL_UNIT_PATTERN = /\b(second|minute|hour|day|week|month|year)s?\b/gi

function canonicalizeInterval(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value
    .trim()
    .replace(/\s+/g, ' ')
    .replace(INTERVAL_UNIT_PATTERN, (unit) => unit.toUpperCase().replace(/S$/, ''))
}

function canonicalizeRefresh(
  refresh: MaterializedViewRefresh | undefined
): MaterializedViewRefresh | undefined {
  if (!refresh) return undefined

  const dependsOn = refresh.dependsOn
    ? [...refresh.dependsOn]
        .map((dep) => ({ database: dep.database.trim(), name: dep.name.trim() }))
        .sort((a, b) => {
          const aKey = `${a.database}.${a.name}`
          const bKey = `${b.database}.${b.name}`
          return compareCodePoints(aKey, bKey)
        })
    : undefined

  const settings = refresh.settings
    ? Object.fromEntries(
        Object.entries(refresh.settings).sort(([a], [b]) => compareCodePoints(a, b))
      )
    : undefined

  const canonical: MaterializedViewRefresh = {}
  const every = canonicalizeInterval(refresh.every)
  const after = canonicalizeInterval(refresh.after)
  const offset = canonicalizeInterval(refresh.offset)
  const randomize = canonicalizeInterval(refresh.randomize)
  if (every !== undefined) canonical.every = every
  if (after !== undefined) canonical.after = after
  if (offset !== undefined) canonical.offset = offset
  if (randomize !== undefined) canonical.randomize = randomize
  if (dependsOn && dependsOn.length > 0) canonical.dependsOn = dependsOn
  if (settings && Object.keys(settings).length > 0) canonical.settings = settings
  if (refresh.append) canonical.append = true
  if (refresh.empty) canonical.empty = true
  return canonical
}

function canonicalizeMaterializedView(def: MaterializedViewDefinition): MaterializedViewDefinition {
  const canonical: MaterializedViewDefinition = {
    ...def,
    database: def.database.trim(),
    name: def.name.trim(),
    to: {
      database: def.to.database.trim(),
      name: def.to.name.trim(),
    },
    as: normalizeSQLFragment(def.as),
    comment: canonicalizeComment(def.comment),
  }
  const refresh = canonicalizeRefresh(def.refresh)
  if (refresh) {
    canonical.refresh = refresh
  } else {
    delete canonical.refresh
  }
  return canonical
}

function canonicalizeDictionaryAttribute(attribute: DictionaryAttribute): DictionaryAttribute {
  return {
    ...attribute,
    name: attribute.name.trim(),
    type: typeof attribute.type === 'string' ? attribute.type.trim() : attribute.type,
  }
}

function canonicalizeDictionary(def: DictionaryDefinition): DictionaryDefinition {
  const settings = def.settings
    ? Object.fromEntries(Object.entries(def.settings).sort(([a], [b]) => compareCodePoints(a, b)))
    : undefined

  return {
    ...def,
    database: def.database.trim(),
    name: def.name.trim(),
    renamedFrom: def.renamedFrom
      ? {
          database: def.renamedFrom.database?.trim(),
          name: def.renamedFrom.name.trim(),
        }
      : undefined,
    attributes: def.attributes.map(canonicalizeDictionaryAttribute),
    primaryKey: normalizeKeyColumns(
      def.primaryKey,
      new Set(def.attributes.map((attribute) => attribute.name.trim()))
    ),
    source: normalizeSQLFragment(def.source),
    layout: normalizeSQLFragment(def.layout),
    lifetime: normalizeSQLFragment(def.lifetime),
    range: def.range
      ? { min: def.range.min.trim(), max: def.range.max.trim() }
      : undefined,
    settings: settings && Object.keys(settings).length > 0 ? settings : undefined,
    comment: canonicalizeComment(def.comment),
  }
}

export function canonicalizeDefinition(def: SchemaDefinition, options: CanonicalizeOptions = {}): SchemaDefinition {
  if (def.kind === 'database') return database({ name: def.name.trim(), engine: def.engine?.trim() })
  if (def.kind === 'table') return canonicalizeTable(def, options)
  if (def.kind === 'view') return canonicalizeView(def)
  if (def.kind === 'dictionary') return canonicalizeDictionary(def)
  return canonicalizeMaterializedView(def)
}

export function definitionKey(def: SchemaDefinition): string {
  if (def.kind === 'database') return `database:${def.name}`
  return `${def.kind}:${def.database}.${def.name}`
}

export function canonicalizeDefinitions(
  definitions: SchemaDefinition[],
  options: CanonicalizeOptions = {}
): SchemaDefinition[] {
  const dedup = new Map<string, SchemaDefinition>()
  for (const def of definitions) {
    const normalized = canonicalizeDefinition(def, options)
    const key = definitionKey(normalized)
    const existing = dedup.get(key)
    if (normalized.kind === 'database' && existing?.kind === 'database' && normalized.engine !== existing.engine) {
      const describe = (engine?: string) => engine === undefined ? 'server default' : engineName(engine) || 'invalid engine'
      const first = describe(existing.engine)
      const second = describe(normalized.engine)
      const conflict = first === second ? `different expressions for ${first}` : `${first} and ${second}`
      throw new Error(`Conflicting engine declarations for database ${normalized.name}: ${conflict}`)
    }
    dedup.set(key, normalized)
  }

  return [...dedup.values()].sort((a, b) => {
    const kindOrder = sortKind(a.kind) - sortKind(b.kind)
    if (kindOrder !== 0) return kindOrder
    const dbOrder = compareCodePoints(a.database, b.database)
    if (dbOrder !== 0) return dbOrder
    return compareCodePoints(a.name, b.name)
  })
}

export function collectDefinitionsFromModule(
  mod: Record<string, unknown>,
  options: CanonicalizeOptions = {}
): SchemaDefinition[] {
  const out: SchemaDefinition[] = []

  const walk = (value: unknown) => {
    if (!value) return
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry)
      return
    }
    if (isSchemaDefinition(value)) {
      out.push(value)
      return
    }
  }

  for (const value of Object.values(mod)) walk(value)
  return canonicalizeDefinitions(out, options)
}
