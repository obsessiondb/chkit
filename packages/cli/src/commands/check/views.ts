import { listViewDetails, type ClickHouseExecutor, type ClickHouseSettings, type IntrospectedView } from '@chkit/clickhouse'
import {
  compareCodePoints,
  isTrivia,
  listWritableColumns,
  renderQualifiedName,
  tokenizeSQL,
  type SchemaDefinition,
} from '@chkit/core'

export interface ViewCheck {
  /** Views ClickHouse gave a verdict on, the broken ones included. */
  checked: number
  broken: { view: string; error: string }[]
  notChecked: { view: string; reason: 'parameterized' | 'access_denied' | 'server_error'; error?: string }[]
}

const CONCURRENT_VIEWS = 4

// DESCRIBE runs scalar subqueries. These stop each one after its first rows.
// The old analyzer's DESCRIBE does not look inside views.
const ANALYZER: ClickHouseSettings = { allow_experimental_analyzer: 1 }
const LIMITS: ClickHouseSettings = {
  ...ANALYZER,
  max_threads: 1,
  max_block_size: '1',
  max_rows_to_read: '1',
  read_overflow_mode: 'break',
}

const ACCESS_DENIED = 497
const EMPTY_LIST_OF_COLUMNS_QUERIED = 51
/** Errors about the query itself. Any other, such as a timeout, says nothing about the view. */
const BROKEN_CODES: ReadonlySet<number> = new Set([
  8, // THERE_IS_NO_COLUMN
  10, // NOT_FOUND_COLUMN_IN_BLOCK
  16, // NO_SUCH_COLUMN_IN_TABLE
  20, // NUMBER_OF_COLUMNS_DOESNT_MATCH
  35, // TOO_FEW_ARGUMENTS_FOR_FUNCTION
  36, // BAD_ARGUMENTS
  42, // NUMBER_OF_ARGUMENTS_DOESNT_MATCH
  43, // ILLEGAL_TYPE_OF_ARGUMENT
  44, // ILLEGAL_COLUMN
  46, // UNKNOWN_FUNCTION
  47, // UNKNOWN_IDENTIFIER
  50, // UNKNOWN_TYPE
  EMPTY_LIST_OF_COLUMNS_QUERIED,
  53, // TYPE_MISMATCH
  60, // UNKNOWN_TABLE
  62, // SYNTAX_ERROR
  63, // UNKNOWN_AGGREGATE_FUNCTION
  70, // CANNOT_CONVERT_TYPE
  81, // UNKNOWN_DATABASE
  179, // MULTIPLE_EXPRESSIONS_FOR_ALIAS
  184, // ILLEGAL_AGGREGATION
  207, // AMBIGUOUS_IDENTIFIER
  215, // NOT_AN_AGGREGATE
  218, // TABLE_IS_DROPPED
  258, // UNION_ALL_RESULT_STRUCTURES_MISMATCH
  352, // AMBIGUOUS_COLUMN_NAME
  386, // NO_COMMON_TYPE
  403, // INVALID_JOIN_ON_EXPRESSION
])

/** Tries every view and materialized view in `definitions` on the live server, without writing or refreshing any. */
export async function checkViews(db: ClickHouseExecutor, definitions: readonly SchemaDefinition[]): Promise<ViewCheck> {
  const views = definitions
    .flatMap((def) => (def.kind === 'view' || def.kind === 'materialized_view' ? [{ database: def.database, name: def.name, key: `${def.database}.${def.name}` }] : []))
    .sort((a, b) => compareCodePoints(a.key, b.key))
  const result: ViewCheck = { checked: 0, broken: [], notChecked: [] }
  if (views.length === 0) return result

  const details = await listViewDetails(db, [...new Set(views.map((view) => view.database))], new Set(views.map((view) => view.key)))
  const live = new Map(details.map((view) => [`${view.database}.${view.name}`, view]))
  const limits = (await db.canChangeSettings?.()) === false ? undefined : LIMITS
  const concurrent = db.openConcurrent?.()
  try {
    const queue = views.values()
    await Promise.all(Array.from({ length: CONCURRENT_VIEWS }, async () => {
      for (const view of queue) await checkView(concurrent ?? db, view, live.get(view.key), limits, result)
    }))
  } finally {
    await concurrent?.close()
  }
  result.broken.sort((a, b) => compareCodePoints(a.view, b.view))
  result.notChecked.sort((a, b) => compareCodePoints(a.view, b.view))
  return result
}

async function checkView(
  db: ClickHouseExecutor,
  { database, name, key }: { database: string; name: string; key: string },
  live: IntrospectedView | undefined,
  limits: ClickHouseSettings | undefined,
  result: ViewCheck
): Promise<void> {
  if (live?.kind === 'view' && hasParameters(live.query)) {
    result.notChecked.push({ view: key, reason: 'parameterized' })
    return
  }
  try {
    const error = await tryView(db, renderQualifiedName(database, name), live, limits).catch((failure: unknown) => {
      // A subquery cut short can fail on its own, so only the full query proves an error.
      if (!limits || serverCode(failure) === undefined) throw failure
      return tryView(db, renderQualifiedName(database, name), live, ANALYZER)
    })
    result.checked++
    if (error) result.broken.push({ view: key, error })
  } catch (failure) {
    const code = serverCode(failure)
    if (code === undefined) throw failure
    const error = failure instanceof Error ? failure.message.trim() : String(failure)
    // Before 26.3, a parameterized view reports this even to a user without grants, whose listing lacks the view.
    if (code === EMPTY_LIST_OF_COLUMNS_QUERIED && !live) result.notChecked.push({ view: key, reason: 'parameterized' })
    else if (code === ACCESS_DENIED) result.notChecked.push({ view: key, reason: 'access_denied', error })
    else if (BROKEN_CODES.has(code)) {
      result.checked++
      result.broken.push({ view: key, error })
    } else result.notChecked.push({ view: key, reason: 'server_error', error })
  }
}

/**
 * Reading a materialized view only reads its target, so its live query is
 * described instead. ClickHouse stores that query with every name qualified.
 */
async function tryView(
  db: ClickHouseExecutor,
  view: string,
  live: IntrospectedView | undefined,
  settings: ClickHouseSettings | undefined
): Promise<string | undefined> {
  const query = live?.kind === 'materialized_view' ? live.query : `SELECT * FROM ${view}`
  const outputs = await db.query<{ name: string }>(`DESCRIBE (${query})`, settings)
  if (live?.kind !== 'materialized_view' || !live.to) return undefined
  const target = renderQualifiedName(live.to.database, live.to.name)
  const columns = await listWritableColumns(target, (sql) => db.query(sql, settings))
  const missing = outputs.filter((output) => !columns.includes(output.name)).map((output) => JSON.stringify(output.name))
  return missing.length ? `Its target ${target} has no column ${missing.join(', ')}, so ClickHouse drops the values.` : undefined
}

function hasParameters(query: string): boolean {
  const tokens = tokenizeSQL(query).filter((token) => !isTrivia(token))
  return tokens.some((token, i) => token.text === '{' && tokens[i + 2]?.text === ':')
}

/** The ClickHouse error code, or undefined when the server did not answer. */
function serverCode(error: unknown): number | undefined {
  const code = error instanceof Error && 'code' in error ? String(error.code) : ''
  return /^\d+$/.test(code) ? Number(code) : undefined
}
