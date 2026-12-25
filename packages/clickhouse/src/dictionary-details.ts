import type { ClickHouseExecutor } from './index.js'

import { decodeSQL, storedSQL, type StoredSQL } from './sql-transport.js'

export interface IntrospectedDictionary {
  database: string
  name: string
  /** The `CREATE DICTIONARY` statement as ClickHouse stores it, with secrets shown as `[HIDDEN]`. */
  createQuery: string
}

interface SystemDictionaryRow {
  database: string
  name: string
  ddl: StoredSQL
}

/**
 * The dictionaries in `databases`, with the statement ClickHouse stores for
 * each. Read from `system.tables`, not `system.dictionaries`: the latter shows
 * an empty source and layout until the dictionary first loads. A table with
 * `ENGINE = Dictionary(...)` has the same engine name and is left out.
 */
export async function listDictionaryDetails(
  executor: Pick<ClickHouseExecutor, 'query'>,
  databases: string[],
  qualifiedNames?: ReadonlySet<string>
): Promise<IntrospectedDictionary[]> {
  if (databases.length === 0) return []
  const quotedDatabases = databases.map((db) => `'${db.replace(/'/g, "''")}'`).join(', ')
  const rows = await executor.query<SystemDictionaryRow>(
    `SELECT database, name, ${storedSQL('create_table_query')} AS ddl
FROM system.tables
WHERE is_temporary = 0
  AND database IN (${quotedDatabases})
  AND engine = 'Dictionary'
  AND startsWith(create_table_query, 'CREATE DICTIONARY')`
  )
  return rows.flatMap(({ database, name, ddl }) => {
    const key = `${database}.${name}`
    if (qualifiedNames && !qualifiedNames.has(key)) return []
    return [{ database, name, createQuery: decodeSQL(ddl, `CREATE DICTIONARY ${key}`) }]
  })
}
