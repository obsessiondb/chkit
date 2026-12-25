import { identifierName, isTrivia, stringLiteralValue, tokenizeSQL, type ViewSecurity } from '@chkit/core'

import type { ClickHouseExecutor, SystemTableRow } from './index.js'
import { decodeSQL, storedSQL, type StoredSQL } from './sql-transport.js'

export interface IntrospectedView extends ViewSecurity {
  kind: 'view' | 'materialized_view'
  database: string
  name: string
  /** The SELECT as ClickHouse stores it (`system.tables.as_select`). */
  query: string
  /** The `TO` target of a materialized view, when it has one. */
  to?: { database: string; name: string }
}

interface SystemViewRow {
  database: string
  name: string
  engine: string
  query: StoredSQL
  ddl: StoredSQL
}

/**
 * The views and materialized views in `databases`, with the query ClickHouse
 * stores for each. ClickHouse qualifies unqualified table names in that query
 * with the database the view was created from, so `FROM events` comes back as
 * `FROM analytics.events`.
 */
export async function listViewDetails(
  executor: Pick<ClickHouseExecutor, 'query'>,
  databases: string[],
  qualifiedNames?: ReadonlySet<string>
): Promise<IntrospectedView[]> {
  if (databases.length === 0) return []
  const quotedDatabases = databases.map((db) => `'${db.replace(/'/g, "''")}'`).join(', ')
  const rows = await executor.query<SystemViewRow>(
    `SELECT database, name, engine, ${storedSQL('as_select')} AS query, ${storedSQL('create_table_query')} AS ddl
FROM system.tables
WHERE is_temporary = 0
  AND database IN (${quotedDatabases})
  AND engine IN ('View', 'MaterializedView')`
  )
  const selected = qualifiedNames ? rows.filter((row) => qualifiedNames.has(`${row.database}.${row.name}`)) : rows
  return selected.map((row) => {
    const name = `${row.database}.${row.name}`
    const ddl = decodeSQL(row.ddl, `CREATE VIEW ${name}`)
    const query = decodeSQL(row.query, `query of ${name}`)
    const security = parseViewSecurity(ddl)
    if (row.engine === 'View') {
      return { kind: 'view', database: row.database, name: row.name, query, ...security }
    }
    const to = parseMaterializedViewTarget(ddl, row.database)
    return {
      kind: 'materialized_view',
      database: row.database,
      name: row.name,
      query,
      ...security,
      ...(to ? { to } : {}),
    }
  })
}

/**
 * The `TO [db.]name` of a `CREATE MATERIALIZED VIEW` statement: the first
 * top-level `TO` after the view name and before `AS`. A materialized view with
 * an inner table has none.
 */
export function parseMaterializedViewTarget(
  createQuery: string | undefined,
  fallbackDatabase: string
): { database: string; name: string } | undefined {
  if (!createQuery) return undefined
  const tokens = tokenizeSQL(createQuery).filter((token) => !isTrivia(token))
  const nameAt = (i: number): string | undefined => {
    const token = tokens[i]
    return token ? identifierName(token) : undefined
  }
  // Skip `CREATE MATERIALIZED VIEW <db>.<name>`.
  let i = tokens[4]?.text === '.' ? 6 : 4
  let depth = 0
  for (; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    if (token.text === '(') depth++
    else if (token.text === ')') depth--
    if (depth !== 0 || token.kind !== 'identifier') continue
    const keyword = token.text.toUpperCase()
    // A materialized view with an inner table has an engine and no `TO`.
    if (keyword === 'AS' || keyword === 'ENGINE') return undefined
    if (keyword !== 'TO') continue
    const first = nameAt(i + 1)
    if (first === undefined) return undefined
    if (tokens[i + 2]?.text !== '.') return { database: fallbackDatabase, name: first }
    const second = nameAt(i + 3)
    return second === undefined ? undefined : { database: first, name: second }
  }
  return undefined
}

function parseViewSecurity(createQuery: string | undefined): ViewSecurity {
  if (!createQuery) return {}
  const tokens = tokenizeSQL(createQuery).filter((token) => !isTrivia(token))
  const security: ViewSecurity = {}
  const keyword = (index: number): string | undefined => {
    const token = tokens[index]
    return token?.kind === 'identifier' ? token.text.toUpperCase() : undefined
  }
  let depth = 0
  for (const [index, token] of tokens.entries()) {
    if (token.text === '(' || token.text === '[' || token.text === '{') depth++
    else if (token.text === ')' || token.text === ']' || token.text === '}') depth--
    if (depth !== 0) continue
    if (keyword(index) === 'AS' && (keyword(index + 1) === 'SELECT' || keyword(index + 1) === 'WITH')) break
    if (keyword(index) === 'DEFINER' && tokens[index + 1]?.text === '=') {
      const user = tokens[index + 2]
      if (user) security.definer = identifierName(user) ?? stringLiteralValue(user)
    }
    if (keyword(index) === 'SQL' && keyword(index + 1) === 'SECURITY') {
      const mode = keyword(index + 2)
      if (mode === 'DEFINER' || mode === 'INVOKER' || mode === 'NONE') security.sqlSecurity = mode
    }
  }
  return security
}

export async function listNonTableRows(
  db: Pick<ClickHouseExecutor, 'query'>,
  databases: string[]
): Promise<SystemTableRow[]> {
  if (databases.length === 0) return []
  const quotedDatabases = databases.map((dbName) => `'${dbName.replace(/'/g, "''")}'`).join(', ')
  const rows = await db.query<SystemTableRow & { ddl: StoredSQL }>(
    `SELECT database, name, engine, ${storedSQL('create_table_query')} AS ddl, comment
FROM system.tables
WHERE is_temporary = 0
  AND database IN (${quotedDatabases})
  AND engine IN ('View', 'MaterializedView', 'Dictionary')`
  )
  return rows.map(({ ddl, ...row }) => ({
    ...row,
    create_table_query: decodeSQL(ddl, `DDL of ${row.database}.${row.name}`),
  }))
}
