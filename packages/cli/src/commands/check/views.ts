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
  notChecked: { view: string; reason: 'parameterized' | 'access_denied' | 'not_created' | 'not_confirmed' | 'server_error'; error?: string }[]
}

const CONCURRENT_VIEWS = 4

// DESCRIBE runs scalar subqueries. These stop each one after its first rows.
const LIMITS: ClickHouseSettings = {
  max_threads: 1,
  max_block_size: '1',
  max_rows_to_read: '1',
  read_overflow_mode: 'break',
  // The query cache rejects any overflow mode but 'throw'.
  use_query_cache: 0,
}

const ACCESS_DENIED = 497
const EMPTY_LIST_OF_COLUMNS_QUERIED = 51
const UNKNOWN_TABLE = 60
const UNKNOWN_DATABASE = 81
const READONLY = 164
const NO_COMMON_TYPE = 386
const SETTING_CONSTRAINT_VIOLATION = 452
/**
 * Not tried again: errors a shortened scalar subquery does not cause, unless it picks the table `merge()`
 * reads (47) or an aggregate function by name (43), and server limits a second try would only strain.
 */
const CONCLUSIVE_CODES: ReadonlySet<number> = new Set([
  43, // ILLEGAL_TYPE_OF_ARGUMENT
  46, // UNKNOWN_FUNCTION
  47, // UNKNOWN_IDENTIFIER
  159, // TIMEOUT_EXCEEDED
  181, // ILLEGAL_FINAL
  202, // TOO_MANY_SIMULTANEOUS_QUERIES
  241, // MEMORY_LIMIT_EXCEEDED
  NO_COMMON_TYPE,
  ACCESS_DENIED,
])
/** Errors about the query itself. Any other, such as a timeout, says nothing about the view. */
const BROKEN_CODES: ReadonlySet<number> = new Set([
  8, // THERE_IS_NO_COLUMN
  10, // NOT_FOUND_COLUMN_IN_BLOCK
  16, // NO_SUCH_COLUMN_IN_TABLE
  20, // NUMBER_OF_COLUMNS_DOESNT_MATCH
  35, // TOO_FEW_ARGUMENTS_FOR_FUNCTION
  36, // BAD_ARGUMENTS
  38, // CANNOT_PARSE_DATE
  41, // CANNOT_PARSE_DATETIME
  42, // NUMBER_OF_ARGUMENTS_DOESNT_MATCH
  43, // ILLEGAL_TYPE_OF_ARGUMENT
  44, // ILLEGAL_COLUMN
  46, // UNKNOWN_FUNCTION
  47, // UNKNOWN_IDENTIFIER
  48, // NOT_IMPLEMENTED
  50, // UNKNOWN_TYPE
  EMPTY_LIST_OF_COLUMNS_QUERIED,
  53, // TYPE_MISMATCH
  UNKNOWN_TABLE,
  62, // SYNTAX_ERROR
  63, // UNKNOWN_AGGREGATE_FUNCTION
  70, // CANNOT_CONVERT_TYPE
  72, // CANNOT_PARSE_NUMBER
  80, // INCORRECT_QUERY
  UNKNOWN_DATABASE,
  141, // SAMPLING_NOT_SUPPORTED
  179, // MULTIPLE_EXPRESSIONS_FOR_ALIAS
  181, // ILLEGAL_FINAL
  184, // ILLEGAL_AGGREGATION
  207, // AMBIGUOUS_IDENTIFIER
  215, // NOT_AN_AGGREGATE
  218, // TABLE_IS_DROPPED
  258, // UNION_ALL_RESULT_STRUCTURES_MISMATCH
  352, // AMBIGUOUS_COLUMN_NAME
  376, // CANNOT_PARSE_UUID
  NO_COMMON_TYPE,
  403, // INVALID_JOIN_ON_EXPRESSION
  467, // CANNOT_PARSE_BOOL
  675, // CANNOT_PARSE_IPV4
  676, // CANNOT_PARSE_IPV6
  691, // UNKNOWN_ELEMENT_OF_ENUM
])

/**
 * Tries every view and materialized view in `definitions` on the live server, without writing or refreshing any.
 * With `pending` migrations, a view the server lacks is not broken: one of them may create it.
 */
export async function checkViews(db: ClickHouseExecutor, definitions: readonly SchemaDefinition[], { pending = false } = {}): Promise<ViewCheck> {
  const views = definitions
    .flatMap((def) => (def.kind === 'view' || def.kind === 'materialized_view' ? [{ database: def.database, name: def.name, key: `${def.database}.${def.name}` }] : []))
    .sort((a, b) => compareCodePoints(a.key, b.key))
  const result: ViewCheck = { checked: 0, broken: [], notChecked: [] }
  if (views.length === 0) return result

  const details = await listViewDetails(db, [...new Set(views.map((view) => view.database))], new Set(views.map((view) => view.key)))
  const live = new Map(details.map((view) => [`${view.database}.${view.name}`, view]))
  const limited = await canLimit(db)
  const concurrent = db.openConcurrent?.()
  try {
    const queue = views.values()
    await Promise.all(Array.from({ length: CONCURRENT_VIEWS }, async () => {
      for (const view of queue) await checkView(concurrent ?? db, view, live.get(view.key), { limited, pending }, result)
    }))
  } finally {
    await concurrent?.close()
  }
  result.broken.sort((a, b) => compareCodePoints(a.view, b.view))
  result.notChecked.sort((a, b) => compareCodePoints(a.view, b.view))
  return result
}

/**
 * Whether `DESCRIBE (SELECT * FROM view)` can run with the read limits. Not for a user who may not
 * change settings, nor with the old analyzer, whose DESCRIBE does not look inside views.
 */
async function canLimit(db: ClickHouseExecutor): Promise<boolean> {
  try {
    const [row] = await db.query<{ analyzer: boolean | number }>("SELECT getSetting('allow_experimental_analyzer') AS analyzer", LIMITS)
    return Number(row?.analyzer) === 1
  } catch (error) {
    if ([READONLY, SETTING_CONSTRAINT_VIOLATION].includes(serverCode(error) ?? 0)) return false
    throw error
  }
}

async function checkView(
  db: ClickHouseExecutor,
  { database, name, key }: { database: string; name: string; key: string },
  live: IntrospectedView | undefined,
  { limited, pending }: { limited: boolean; pending: boolean },
  result: ViewCheck
): Promise<void> {
  if (live?.kind === 'view' && hasParameters(live.query)) {
    result.notChecked.push({ view: key, reason: 'parameterized' })
    return
  }
  // Without SHOW COLUMNS on the view, ClickHouse 26.12 lists it with an empty statement.
  if (live && !live.query && (live.kind === 'materialized_view' || !limited)) {
    result.notChecked.push({ view: key, reason: 'access_denied', error: `This user lacks the grant SHOW COLUMNS ON ${renderQualifiedName(database, name)}.` })
    return
  }
  // A materialized view's own SELECT only reads its target. ClickHouse stores the query with every name qualified.
  const query = live && (live.kind === 'materialized_view' || !limited) ? live.query : `SELECT * FROM ${renderQualifiedName(database, name)}`
  try {
    // view() takes the types of scalar subqueries without running them, but trusts the columns stored for a view it reads.
    const outputs = await (limited || !live ? describe(db, `(${query})`, limited ? LIMITS : undefined) : describe(db, `TABLE view(${query})`)).catch((failure: unknown) => {
      // A subquery cut short can fail on its own, so only the full query proves these errors.
      const code = serverCode(failure)
      if (!limited || code === undefined || CONCLUSIVE_CODES.has(code)) throw failure
      const full = (settings?: ClickHouseSettings) => describe(db, `(${query})`, settings)
      // A user who may not set 60 seconds, such as one capped at 30, keeps their own time limit.
      return full({ max_execution_time: 60 }).catch((second: unknown) => {
        if (serverCode(second) !== SETTING_CONSTRAINT_VIOLATION) throw second
        return full()
      }).catch((second: unknown) => {
        if (failure instanceof Error && second instanceof Error && [159, 202, 241].includes(serverCode(second) ?? 0)) {
          second.message = `${failure.message.trim()} Not confirmed: ${second.message}`
        }
        throw second
      })
    })
    if (limited) await checkJoinKeys(db, query)
    // view() plans only the query, so it misses a column that the view still declares but no longer gets.
    const declared = live?.kind === 'view' && !limited ? await describe(db, `TABLE ${renderQualifiedName(database, name)}`) : []
    const lost = declared.filter((column) => !outputs.includes(column)).map((column) => JSON.stringify(column))
    const error = lost.length
      ? `Its query no longer returns ${lost.join(', ')}.`
      : live?.kind === 'materialized_view' && live.to ? await missingOutputs(db, outputs, live.to) : undefined
    result.checked++
    if (error) result.broken.push({ view: key, error })
  } catch (failure) {
    const code = serverCode(failure)
    if (code === undefined) throw failure
    const error = failure instanceof Error ? failure.message.trim() : String(failure)
    // A parameterized view reports this even to a user without grants, who cannot see its query.
    if (code === EMPTY_LIST_OF_COLUMNS_QUERIED && !live?.query) result.notChecked.push({ view: key, reason: 'parameterized' })
    // A `readonly = 1` user may not call table functions such as remote(), url() or s3().
    else if (code === ACCESS_DENIED || code === READONLY) result.notChecked.push({ view: key, reason: 'access_denied', error })
    else if (pending && !live && (code === UNKNOWN_TABLE || code === UNKNOWN_DATABASE)) result.notChecked.push({ view: key, reason: 'not_created', error })
    // view() gives a scalar subquery a default value, which can cause the error. Running the subquery has no limit here.
    else if (!limited && BROKEN_CODES.has(code) && !CONCLUSIVE_CODES.has(code) && code !== UNKNOWN_TABLE && hasSubquery(query)) {
      result.notChecked.push({ view: key, reason: 'not_confirmed', error })
    } else if (BROKEN_CODES.has(code)) {
      result.checked++
      result.broken.push({ view: key, error })
    } else result.notChecked.push({ view: key, reason: 'server_error', error })
  }
}

/**
 * DESCRIBE accepts join keys without a common type, EXPLAIN does not. Its other errors can come from a
 * working view, such as a materialized view on a Kafka table, which a SELECT may not read.
 */
async function checkJoinKeys(db: ClickHouseExecutor, query: string): Promise<void> {
  await db.query(`EXPLAIN SELECT * FROM (${query})`, LIMITS).catch((error: unknown) => {
    const code = serverCode(error)
    if (code === undefined || CONCLUSIVE_CODES.has(code)) throw error
  })
}

async function describe(db: ClickHouseExecutor, source: string, settings?: ClickHouseSettings): Promise<string[]> {
  return (await db.query<{ name: string }>(`DESCRIBE ${source}`, settings)).map((column) => column.name)
}

async function missingOutputs(db: ClickHouseExecutor, outputs: string[], to: { database: string; name: string }): Promise<string | undefined> {
  const target = renderQualifiedName(to.database, to.name)
  const columns = await listWritableColumns(target, (sql) => db.query(sql))
  const missing = outputs.filter((output) => !columns.includes(output)).map((output) => JSON.stringify(output))
  return missing.length ? `Its target ${target} has no column ${missing.join(', ')}: an insert loses the value, a refresh fails.` : undefined
}

function hasSubquery(query: string): boolean {
  return tokenizeSQL(query).filter((token) => token.kind === 'identifier' && token.text.toUpperCase() === 'SELECT').length > 1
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
