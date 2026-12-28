import {
  inferSchemaKindFromEngine,
  parseDictionaryAttributesFromCreateDictionaryQuery,
  parseDictionaryPrimaryKeyFromCreateDictionaryQuery,
  parseDictionaryRangeFromCreateDictionaryQuery,
  parseDictionarySettingsFromCreateDictionaryQuery,
  parseLayoutFromCreateDictionaryQuery,
  parseLifetimeFromCreateDictionaryQuery,
  parseMaterializedViewTarget,
  parseSourceFromCreateDictionaryQuery,
  readViewHeader,
  type IntrospectedTable,
} from '@chkit/clickhouse'
import {
  isTrivia,
  tokenizeSQL,
  type DictionaryDefinition,
  type MaterializedViewDefinition,
  type ViewDefinition,
} from '@chkit/core'

export interface SystemTableRow {
  database: string
  name: string
  engine: string
  create_table_query?: string
  /** `system.tables.comment`, as ClickHouse decoded it. */
  comment?: string
}

export type IntrospectedObject =
  | ({ kind: 'table' } & IntrospectedTable)
  | ({ kind: 'view' } & Pick<ViewDefinition, 'database' | 'name' | 'as' | 'comment'>)
  | ({ kind: 'materialized_view' } & Pick<
      MaterializedViewDefinition,
      'database' | 'name' | 'to' | 'as' | 'refresh' | 'comment'
    >)
  | ({ kind: 'dictionary' } & Pick<
      DictionaryDefinition,
      | 'database'
      | 'name'
      | 'attributes'
      | 'primaryKey'
      | 'source'
      | 'layout'
      | 'lifetime'
      | 'range'
      | 'settings'
      | 'comment'
    >)
  | IntrospectedTable

function mapDictionaryRowToDefinition(
  row: SystemTableRow
): Extract<IntrospectedObject, { kind: 'dictionary' }> | null {
  const query = row.create_table_query
  const attributes = parseDictionaryAttributesFromCreateDictionaryQuery(query)
  const primaryKey = parseDictionaryPrimaryKeyFromCreateDictionaryQuery(query)
  const source = parseSourceFromCreateDictionaryQuery(query)
  const layout = parseLayoutFromCreateDictionaryQuery(query)
  const lifetime = parseLifetimeFromCreateDictionaryQuery(query)
  if (attributes.length === 0 || primaryKey.length === 0 || !source || !layout || !lifetime) {
    return null
  }
  const range = parseDictionaryRangeFromCreateDictionaryQuery(query)
  const settings = parseDictionarySettingsFromCreateDictionaryQuery(query)
  return {
    kind: 'dictionary',
    database: row.database,
    name: row.name,
    attributes,
    primaryKey,
    source,
    layout,
    lifetime,
    ...(range ? { range } : {}),
    ...(settings ? { settings } : {}),
    ...(row.comment ? { comment: row.comment } : {}),
  }
}

export function mapSystemTableRowToDefinition(
  row: SystemTableRow
): Exclude<IntrospectedObject, IntrospectedTable> | null {
  const kind = inferSchemaKindFromEngine(row.engine)
  if (kind === 'view') {
    const as = parseAsClause(row.create_table_query)
    if (!as) return null
    return { kind: 'view', database: row.database, name: row.name, as, ...(row.comment ? { comment: row.comment } : {}) }
  }
  if (kind === 'materialized_view') {
    const as = parseAsClause(row.create_table_query)
    const to = parseToClause(row.create_table_query, row.database)
    if (!as || !to) return null
    const refresh = readViewHeader(row.create_table_query).refresh
    const base = {
      kind: 'materialized_view' as const,
      database: row.database,
      name: row.name,
      to,
      as,
      ...(row.comment ? { comment: row.comment } : {}),
    }
    return refresh ? { ...base, refresh } : base
  }
  if (kind === 'dictionary') {
    return mapDictionaryRowToDefinition(row)
  }
  return null
}

/**
 * The query after the first top-level `AS`. The statement is read with the SQL
 * lexer, so an `AS` inside a string literal (a `COMMENT`) or a column list is
 * skipped.
 */
export function parseAsClause(query: string | undefined): string | null {
  if (!query) return null
  let depth = 0
  for (const token of tokenizeSQL(query)) {
    if (isTrivia(token)) continue
    if (token.text === '(') depth++
    else if (token.text === ')') depth--
    if (depth !== 0 || token.kind !== 'identifier' || token.text.toUpperCase() !== 'AS') continue
    const asClause = query.slice(token.end).trim().replace(/;$/, '').trim()
    return asClause.length > 0 ? asClause : null
  }
  return null
}

/** The `TO [db.]name` target of a materialized view; null for one with an inner table. */
export function parseToClause(
  query: string | undefined,
  fallbackDatabase: string
): { database: string; name: string } | null {
  return parseMaterializedViewTarget(query, fallbackDatabase) ?? null
}
