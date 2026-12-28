import { renderQualifiedName } from './identifier.js'
import { identifierName, isTrivia, tokenizeSQL } from './sql-lexer.js'
import { stringLiteral } from './sql-literal.js'

/**
 * Stops a MODIFY QUERY whose query outputs a column the view's target lacks:
 * ClickHouse accepts it, then drops that column's values on every insert.
 */
export async function assertViewOutputsInTarget(sql: string, query: <T>(sql: string) => Promise<T[]>): Promise<void> {
  const tokens = tokenizeSQL(sql).filter((token) => !isTrivia(token))
  const word = (i: number) => tokens[i]?.text.toUpperCase()
  const name = (i: number) => (tokens[i] && identifierName(tokens[i])) ?? ''
  const modify = tokens.findIndex((_, i) => word(i) === 'MODIFY' && word(i + 1) === 'QUERY')
  if (modify === -1) return
  const [database, view] = word(3) === '.' ? [name(2), name(4)] : ['', name(2)]
  const label = database ? renderQualifiedName(database, view) : view
  const [row] = await query<{ database: string; ddl: string }>(
    `SELECT database, create_table_query AS ddl FROM system.tables WHERE database = ${database ? stringLiteral(database) : 'currentDatabase()'} AND name = ${stringLiteral(view)}`
  )
  // Without SHOW COLUMNS on the view, ClickHouse 26.12 lists it with an empty statement.
  if (!row?.ddl) throw new Error(`Cannot check the new query of ${label}: the view doesn't exist, or this user lacks the grant SHOW COLUMNS ON ${label}.`)
  const to = parseMaterializedViewTarget(row.ddl, row.database)
  if (!to) return

  const target = renderQualifiedName(to.database, to.name)
  const columns = await listWritableColumns(target, query)
  const end = tokens.at(-1)?.text === ';' ? tokens.at(-1)?.start : undefined
  // Describing the bare query would run its scalar subqueries, which can scan the whole source.
  const missing = (await listWritableColumns(`view(SELECT * FROM (${sql.slice(tokens[modify + 1]?.end, end)}\n))`, query)).filter((column) => !columns.includes(column))
  if (missing.length === 0) return
  throw new Error(
    `The new query of ${label} outputs ${missing.map((column) => JSON.stringify(column)).join(', ')}, but its target ${target} has no such column to write to, so ClickHouse would silently drop the values. The view was not changed. Fix the name with AS, remove the output, or add the column to the target first.`
  )
}

/** The columns of `source` a view can write to: not `ALIAS` or `MATERIALIZED` ones. */
export async function listWritableColumns(source: string, query: <T>(sql: string) => Promise<T[]>): Promise<string[]> {
  return (await query<{ name: string; default_type: string }>(`DESCRIBE TABLE ${source}`))
    .flatMap((column) => /^(ALIAS|MATERIALIZED)$/.test(column.default_type) ? [] : [column.name])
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
