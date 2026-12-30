import { setTimeout as sleep } from 'node:timers/promises'

import { listViewDetails, SQLDecodingError, type ClickHouseExecutor, type ClickHouseSettings, type IntrospectedView } from '@chkit/clickhouse'
import {
  compareCodePoints,
  isTrivia,
  listWritableColumns,
  renderQualifiedName,
  tokenizeSQL,
  type SchemaDefinition,
} from '@chkit/core'

import { HIDDEN_SECRET } from '../drift/compare.js'

export interface ViewCheck {
  /** Views ClickHouse gave a verdict on, the broken ones included. */
  checked: number
  broken: { view: string; error: string }[]
  notChecked: { view: string; reason: 'parameterized' | 'access_denied' | 'hidden_secret' | 'not_created' | 'settings_locked' | 'server_error'; error?: string }[]
}

// DESCRIBE and EXPLAIN run subqueries. These stop each one after its first block, for MergeTree a granule per part.
const LIMITS: ClickHouseSettings = {
  max_threads: 1,
  max_block_size: '1',
  max_rows_to_read: '1',
  read_overflow_mode: 'break',
  // For a view whose own SETTINGS raise max_rows_to_read.
  max_bytes_to_read: '1',
  // EXPLAIN runs an IN subquery only to look up its values in the primary key.
  use_index_for_in_with_subqueries: 0,
  // The query cache rejects any overflow mode but 'throw'.
  use_query_cache: 0,
  describe_include_subcolumns: 0,
}
const SETTINGS_LOCKED = 'Trying views needs a user who may change query settings (readonly = 2 is enough, readonly = 1 is not) and has allow_experimental_analyzer = 1.'

const EMPTY_LIST_OF_COLUMNS_QUERIED = 51
const NO_COMMON_TYPE = 386
const SETTING_CONSTRAINT_VIOLATION = 452
const ACCESS_DENIED = 497
const QUERY_NOT_ALLOWED = 620
/**
 * Server conditions that can pass within seconds, so the view is tried again: timeouts, too many queries, memory,
 * threads, overload, a shutdown, network, storage and Keeper. 373 is a session that a dropped request still locks.
 */
const TEMPORARY_CODES = [86, 159, 160, 173, 202, 209, 210, 236, 241, 279, 373, 394, 439, 499, 745, 999, 1000]
/** These say nothing about the view. Not temporary: a used up quota, a result limit, a table function that cannot read its source. */
const SERVER_CODES: ReadonlySet<number> = new Set([...TEMPORARY_CODES, 201, 396, 636])
/** Seconds to wait before each new attempt, and how long after the first pass one may still start. */
const RETRY_WAITS = [10, 30]
const RETRY_LIMIT = 120
/** Errors a shortened subquery does not cause, unless it picks a name: a wrong argument type, an unknown function or column, FINAL, join keys. */
const CONCLUSIVE_CODES: ReadonlySet<number> = new Set([43, 46, 47, 181, NO_COMMON_TYPE, ACCESS_DENIED])
/** Per code, a call in the error message whose aggregate function or table is not a fixed name: a shortened subquery may have picked the wrong one. */
const PICKED_NAME: Readonly<Record<number, RegExp>> = {
  43: /\b(?:arrayReduce\w*|initializeAggregation)\((?!')/,
  47: /\bmerge\((?!(?:(?:REGEXP\('[^']*'\)|[^(),]+), )?'[^']*'\))/,
}

/**
 * Tries every view and materialized view in `definitions` on the live server, without writing or refreshing any.
 * With `pending` migrations, a view the server lacks is not broken: one of them may create it.
 * Views that a temporary server condition stopped are tried again once all others are done.
 */
export async function checkViews(db: ClickHouseExecutor, definitions: readonly SchemaDefinition[], { pending = false, wait = (seconds: number): Promise<unknown> => sleep(seconds * 1000) } = {}): Promise<ViewCheck> {
  const views = definitions
    .flatMap((def) => (def.kind === 'view' || def.kind === 'materialized_view' ? [{ database: def.database, name: def.name, key: `${def.database}.${def.name}` }] : []))
    .sort((a, b) => compareCodePoints(a.key, b.key))
  const result: ViewCheck = { checked: 0, broken: [], notChecked: [] }
  if (views.length === 0) return result
  let live: Map<string, IntrospectedView> | undefined
  let left = views
  let deadline = Number.POSITIVE_INFINITY
  for (const seconds of [0, ...RETRY_WAITS]) {
    if (left.length === 0 || Date.now() + seconds * 1000 > deadline) break
    if (seconds) {
      deadline = Math.min(deadline, Date.now() + RETRY_LIMIT * 1000)
      await wait(seconds)
    }
    const batch = left
    left = []
    try {
      if (!live) {
        if (!(await canLimit(db))) return { ...result, notChecked: views.map(({ key }) => ({ view: key, reason: 'settings_locked', error: SETTINGS_LOCKED })) }
        const details = await listViewDetails(db, [...new Set(views.map((view) => view.database))], new Set(views.map((view) => view.key)))
        live = new Map(details.map((view) => [`${view.database}.${view.name}`, view]))
      }
    } catch (failure) {
      if (failure instanceof SQLDecodingError || !isServerError(failure)) throw failure
      result.notChecked = views.map(({ key }) => ({ view: key, reason: 'server_error', error: errorText(failure) }))
      if (isTemporary(failure)) left = batch
      continue
    }
    for (const view of batch) {
      if (Date.now() > deadline) break
      result.notChecked = result.notChecked.filter((entry) => entry.view !== view.key)
      await checkView(db, view, live.get(view.key), pending, result, left)
    }
  }
  for (const list of [result.broken, result.notChecked]) list.sort((a, b) => compareCodePoints(a.view, b.view))
  return result
}

/** Whether this user may set the read limits. The old analyzer's DESCRIBE does not look inside views. */
async function canLimit(db: ClickHouseExecutor): Promise<boolean> {
  try {
    const [row] = await db.query<{ analyzer: boolean | number }>("SELECT getSetting('allow_experimental_analyzer') AS analyzer", LIMITS)
    return Number(row?.analyzer) === 1
  } catch (error) {
    // 164: READONLY
    if ([164, SETTING_CONSTRAINT_VIOLATION].includes(serverCode(error) ?? 0)) return false
    throw error
  }
}

/** Adds the view's verdict to `result`, and the view to `retry` if a temporary server condition stopped it. */
async function checkView(
  db: ClickHouseExecutor,
  { database, name, key }: { database: string; name: string; key: string },
  live: IntrospectedView | undefined,
  pending: boolean,
  result: ViewCheck,
  retry: { database: string; name: string; key: string }[]
): Promise<void> {
  const view = renderQualifiedName(database, name)
  if (live?.kind === 'view' && hasParameters(live.query)) {
    result.notChecked.push({ view: key, reason: 'parameterized' })
    return
  }
  // Without SHOW COLUMNS on the view, ClickHouse 26.12 lists it with an empty statement.
  if (live?.kind === 'materialized_view' && !live.query) {
    result.notChecked.push({ view: key, reason: 'access_denied', error: `This user lacks the grant SHOW COLUMNS ON ${view}.` })
    return
  }
  // The masked query is not the one the view runs.
  if (live?.kind === 'materialized_view' && live.query.includes(HIDDEN_SECRET)) {
    result.notChecked.push({ view: key, reason: 'hidden_secret' })
    return
  }
  try {
    // A materialized view's own SELECT only reads its target. ClickHouse stores the query with every name qualified.
    const outputs = await planQuery(db, live?.kind === 'materialized_view' ? live.query : `SELECT * FROM ${view}`)
    const error = live?.kind === 'materialized_view' && live.to ? await missingOutputs(db, outputs, live.to) : undefined
    result.checked++
    if (error) result.broken.push({ view: key, error })
  } catch (failure) {
    const code = serverCode(failure)
    const error = errorText(failure)
    // A parameterized view reports this even to a user without grants, who cannot see its query.
    if (code === EMPTY_LIST_OF_COLUMNS_QUERIED && !live?.query) result.notChecked.push({ view: key, reason: 'parameterized' })
    // The view's query sets something this user may not change.
    else if (code === ACCESS_DENIED || code === SETTING_CONSTRAINT_VIOLATION) result.notChecked.push({ view: key, reason: 'access_denied', error })
    // UNKNOWN_TABLE, UNKNOWN_DATABASE
    else if (pending && !live && (code === 60 || code === 81)) result.notChecked.push({ view: key, reason: 'not_created', error })
    else if (isServerError(failure)) {
      result.notChecked.push({ view: key, reason: 'server_error', error })
      if (isTemporary(failure)) retry.push({ database, name, key })
    } else {
      result.checked++
      result.broken.push({ view: key, error })
    }
  }
}

/** Plans `query` and returns its output names. */
async function planQuery(db: ClickHouseExecutor, query: string): Promise<string[]> {
  const describe = `DESCRIBE (${query})`
  const explain = `EXPLAIN SELECT * FROM (${query})`
  let outputs: { name: string }[]
  try {
    outputs = await confirmed(db, describe)
    // DESCRIBE accepts join keys without a common type, EXPLAIN does not. Its other errors can come from a
    // working view, such as a materialized view on a Kafka table, which a SELECT may not read.
    await db.query(explain, LIMITS).catch((error: unknown) => {
      if (serverCode(error) === NO_COMMON_TYPE || isServerError(error)) throw error
    })
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("_analyzer' is changed in the subquery"))) throw error
    // Before 26.12, a query that turns the old analyzer on for itself needs it on for the whole statement.
    // That analyzer's DESCRIBE does not look inside views and IN subqueries, its EXPLAIN does.
    const old = { allow_experimental_analyzer: 0 } as const
    outputs = await confirmed(db, describe, old)
    await confirmed(db, explain, old).catch((failure: unknown) => {
      if (serverCode(failure) !== QUERY_NOT_ALLOWED) throw failure
    })
  }
  return outputs.map((column) => column.name)
}

/** Runs `sql` with the read limits, and without them if they could have caused its error. */
async function confirmed(db: ClickHouseExecutor, sql: string, own?: ClickHouseSettings): Promise<{ name: string }[]> {
  const run = (settings?: ClickHouseSettings) => db.query<{ name: string }>(sql, { ...settings, ...own })
  return run(LIMITS).catch(async (first: unknown) => {
    const code = serverCode(first)
    // The old analyzer does not always quote the query in its error.
    const context = own ? `${first} ${sql}` : String(first)
    if (code === undefined || SERVER_CODES.has(code) || (CONCLUSIVE_CODES.has(code) && !PICKED_NAME[code]?.test(context))) throw first
    // A shortened subquery can fail on its own, so only the full query proves other errors.
    return run({ max_execution_time: 60 }).catch((second: unknown) => {
      // A user capped below 60 seconds keeps their own limit.
      if (serverCode(second) === SETTING_CONSTRAINT_VIOLATION) return run()
      throw second
    }).catch((second: unknown) => {
      if (first instanceof Error && second instanceof Error && SERVER_CODES.has(serverCode(second) ?? 0)) second.message = `${first.message.trim()} Not confirmed: ${second.message}`
      throw second
    })
  })
}

async function missingOutputs(db: ClickHouseExecutor, outputs: string[], to: { database: string; name: string }): Promise<string | undefined> {
  const target = renderQualifiedName(to.database, to.name)
  const columns = await listWritableColumns(target, (sql) => db.query(sql))
  const missing = outputs.filter((output) => !columns.includes(output)).map((output) => JSON.stringify(output))
  return missing.length ? `Its target ${target} has no column ${missing.join(', ')}: an insert loses the value, a refresh fails.` : undefined
}

function hasParameters(query: string): boolean {
  const tokens = tokenizeSQL(query).filter((token) => !isTrivia(token))
  return tokens.some((token, i) => token.text === '{' && tokens[i + 2]?.text === ':')
}

function isServerError(error: unknown): boolean {
  const code = serverCode(error)
  return code === undefined || SERVER_CODES.has(code)
}

function isTemporary(error: unknown): boolean {
  const code = serverCode(error)
  return code === undefined || TEMPORARY_CODES.includes(code)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.trim() : String(error)
}

/** The ClickHouse error code, or undefined for another error, such as a lost connection. */
function serverCode(error: unknown): number | undefined {
  const code = error instanceof Error && 'code' in error ? String(error.code) : ''
  return /^\d+$/.test(code) ? Number(code) : undefined
}
