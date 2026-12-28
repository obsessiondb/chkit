import { type MaterializedViewRefresh, parseMaterializedViewTarget, type ViewSecurity } from '@chkit/core'

import type { ClickHouseExecutor, SystemTableRow } from './index.js'
import { decodeSQL, storedSQL, type StoredSQL } from './sql-transport.js'
import type { UnmanagedClause } from './unmanaged-clauses.js'
import { readViewHeader } from './view-header.js'

export { parseMaterializedViewTarget }

export interface IntrospectedView extends ViewSecurity {
  kind: 'view' | 'materialized_view'
  database: string
  name: string
  /** The SELECT as ClickHouse stores it (`system.tables.as_select`). */
  query: string
  /** The `TO` target of a materialized view, when it has one. */
  to?: { database: string; name: string }
  refresh?: MaterializedViewRefresh
  unmanagedClauses: UnmanagedClause[]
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
    const { security, refresh, unmanaged } = readViewHeader(ddl)
    const unmanagedClauses = unmanaged.map((clause) => ({ object: name, ...clause }))
    if (row.engine === 'View') {
      return { kind: 'view', database: row.database, name: row.name, query, ...security, unmanagedClauses }
    }
    const to = parseMaterializedViewTarget(ddl, row.database)
    return {
      kind: 'materialized_view',
      database: row.database,
      name: row.name,
      query,
      ...security,
      ...(to ? { to } : {}),
      ...(refresh ? { refresh } : {}),
      unmanagedClauses,
    }
  })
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
