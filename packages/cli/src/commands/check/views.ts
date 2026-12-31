import { setTimeout as sleep } from 'node:timers/promises'

import { listViewDetails, SQLDecodingError, stringLiteral, type ClickHouseExecutor, type ClickHouseSettings, type IntrospectedView } from '@chkit/clickhouse'
import {
  compareCodePoints,
  isTrivia,
  quoteIdentifier,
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

// EXPLAIN runs an IN subquery to look up its values in the primary key, or to filter by it before it reads other columns.
const SKIP_IN: ClickHouseSettings = { use_index_for_in_with_subqueries: 0, optimize_move_to_prewhere: 0 }
// DESCRIBE and EXPLAIN run subqueries. These stop each one after its first block, for MergeTree a granule per part.
const LIMITS: ClickHouseSettings = {
  ...SKIP_IN,
  max_threads: 1,
  max_block_size: '1',
  max_rows_to_read: '1',
  read_overflow_mode: 'break',
  // For a view whose own SETTINGS raise max_rows_to_read.
  max_bytes_to_read: '1',
  // The query cache rejects any overflow mode but 'throw'.
  use_query_cache: 0,
  describe_include_subcolumns: 0,
  print_pretty_type_names: 0,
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
/** Clauses that only drop rows: a value in them decides no name and no type, unless a function or an alias passes it on. */
const FILTERS = ['WHERE', 'PREWHERE', 'HAVING', 'QUALIFY', 'ON', 'LIMIT', 'OFFSET']
const CLAUSES = [...FILTERS, 'SELECT', 'WITH', 'FROM', 'JOIN', 'USING', 'GROUP', 'ORDER', 'BY', 'WINDOW', 'SETTINGS', 'UNION', 'INTERSECT', 'EXCEPT']
/** Words before a parenthesis that is not a function's. `has` returns a UInt8 for any value. */
const NO_CALL = [...CLAUSES, 'AND', 'OR', 'NOT', 'IN', 'LIKE', 'ILIKE', 'HAS']
/** How ClickHouse refuses a cast between two types whatever the value. */
const NO_CAST_CODES: ReadonlySet<number> = new Set([43, 44, 48, 53, 70])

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
  const parameterized = live?.kind === 'view' && hasParameters(live.query)
  const sample = parameterized && sampleCall(view, live.query)
  if (parameterized && !sample) {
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
    let error: string | undefined
    if (sample) for (const statement of ['DESCRIBE', 'EXPLAIN']) {
      const sql = `${statement} (SELECT * FROM ${sample})`
      await db.query(sql, LIMITS).catch((failure: unknown) => {
        if (!anyValueCauses(failure)) throw failure
        return confirmed(db, sql)
      })
    }
    else error = live?.kind === 'materialized_view' ? await planQuery(db, live.query, live.to) : await planQuery(db, `SELECT * FROM ${view}`)
    result.checked++
    if (error) result.broken.push({ view: key, error })
  } catch (failure) {
    const code = serverCode(failure)
    const error = errorText(failure)
    // A parameterized view reports this even to a user without grants, who cannot see its query.
    // ClickHouse 26.12 hides the parameters that a view passes on to another one.
    if (code === EMPTY_LIST_OF_COLUMNS_QUERIED && (!live?.query || live.query.includes(HIDDEN_SECRET))) result.notChecked.push({ view: key, reason: 'parameterized' })
    // The view's query sets something this user may not change.
    else if (code === ACCESS_DENIED || code === SETTING_CONSTRAINT_VIOLATION) result.notChecked.push({ view: key, reason: 'access_denied', error })
    // UNKNOWN_TABLE, UNKNOWN_DATABASE
    else if (pending && !live && (code === 60 || code === 81)) result.notChecked.push({ view: key, reason: 'not_created', error })
    else if (isServerError(failure)) {
      result.notChecked.push({ view: key, reason: 'server_error', error })
      if (isTemporary(failure)) retry.push({ database, name, key })
    } else if (sample && !anyValueCauses(failure)) {
      result.notChecked.push({ view: key, reason: 'parameterized' })
    } else {
      result.checked++
      result.broken.push({ view: key, error })
    }
  }
}

/** Plans `query` and returns why its output does not fit into the target `to`, if so. `old` turns the old analyzer on. */
async function planQuery(db: ClickHouseExecutor, query: string, to?: { database: string; name: string }, old?: ClickHouseSettings): Promise<string | undefined> {
  let outputs: { name: string; type: string }[]
  try {
    outputs = await confirmed(db, `DESCRIBE (${query})`, old)
  } catch (error) {
    if (old || !(error instanceof Error && error.message.includes("_analyzer' is changed in the subquery"))) throw error
    // Before 26.12, a query that turns the old analyzer on for itself needs it on for the whole statement.
    return planQuery(db, query, to, { allow_experimental_analyzer: 0 })
  }
  const explain = (sql: string[] = []) => `EXPLAIN SELECT ${['*', ...sql].join(', ')} FROM (${query})`
  // DESCRIBE accepts join keys without a common type, EXPLAIN does not. Its other errors can come from a
  // working view, such as a materialized view on a Kafka table, which a SELECT may not read.
  // The old analyzer's DESCRIBE does not look inside views and IN subqueries, its EXPLAIN does.
  const plan = () => (old ? confirmed(db, explain(), old) : db.query(explain(), LIMITS)).catch((error: unknown) => {
    const code = serverCode(error)
    if (old ? code !== QUERY_NOT_ALLOWED : code === NO_COMMON_TYPE || isServerError(error)) throw error
  })
  const target = to && renderQualifiedName(to.database, to.name)
  const columns = target ? (await db.query<{ name: string; type: string; default_type: string }>(`DESCRIBE TABLE ${target}`, LIMITS).catch(async (error: unknown) => {
    // An error of the query counts without access to the target too.
    await plan()
    throw error
  })).filter((column) => !/^(ALIAS|MATERIALIZED)$/.test(column.default_type)) : []
  const casts = outputs.flatMap(({ name, type }) => {
    const column = columns.find((candidate) => candidate.name === name)
    // An insert does not convert an EPHEMERAL column, and a refresh turns a bare NULL into the default.
    // The old analyzer plans a scalar subquery with a dummy value, so an insert can have other output types.
    if (old || !column || column.default_type === 'EPHEMERAL' || type === 'Nullable(Nothing)') return []
    // The cast an insert runs. materialize() hides a constant's value, so only the types count.
    return [{ name, from: type, to: column.type, sql: `_CAST(materialize(${quoteIdentifier(name)}), ${stringLiteral(column.type)})` }]
  })
  const failure = (sql: string[], settings?: ClickHouseSettings, limited = true) => {
    const run = (limits?: ClickHouseSettings) => db.query(`DESCRIBE (SELECT ${['*', ...sql].join(', ')} FROM (${query}))`, { ...limits, ...settings })
    return (limited ? run(LIMITS) : unlimited(run)).then(() => 0, (error: unknown) => {
      if (isServerError(error)) throw error
      return serverCode(error) ?? 0
    })
  }
  const all = casts.map((cast) => cast.sql)
  // join_use_nulls changes the type of an aggregate state, and the user who inserts can have the other value.
  const fails = async (limited: boolean) => {
    const first = await failure(all, { join_use_nulls: 0 }, limited)
    const second = first && await failure(all, { join_use_nulls: 1 }, limited)
    return second !== 0 && (NO_CAST_CODES.has(first) || NO_CAST_CODES.has(second))
  }
  const rejected: string[] = []
  if (!all.length || !(await db.query(explain(all), LIMITS).then(() => true, () => false))) {
    // A shortened subquery can fail on its own, or return a value that changes an output's type.
    if (all.length && await fails(true) && !(await failure([])) && await fails(false)) {
      const full = await unlimited((limits) => db.query<{ name: string; type: string }>(`DESCRIBE (${query})`, { ...limits, print_pretty_type_names: 0 }))
      for (const { name, from, to: type, sql } of casts) {
        const actual = full.find((output) => output.name === name)?.type ?? from
        // Casting a default value of the actual type spares another full query.
        const cast = actual === from ? sql : `_CAST(materialize(defaultValueOfTypeName(${stringLiteral(actual)})), ${stringLiteral(type)})`
        if (NO_CAST_CODES.has(await failure([cast]))) rejected.push(`${JSON.stringify(name)} (${actual} does not convert to ${type})`)
      }
    }
    if (!rejected.length) await plan()
  }
  const missing = target ? outputs.filter(({ name }) => !columns.some((column) => column.name === name)).map(({ name }) => JSON.stringify(name)) : []
  return [
    missing.length ? `Its target ${target} has no column ${missing.join(', ')}: an insert loses the value, a refresh fails.` : '',
    rejected.length ? `Its target ${target} cannot store column ${rejected.join(', ')}: every insert or refresh fails.` : '',
  ].filter(Boolean).join(' ') || undefined
}

/** Runs `sql` with the read limits, and without them if they could have caused its error. */
async function confirmed(db: ClickHouseExecutor, sql: string, own?: ClickHouseSettings): Promise<{ name: string; type: string }[]> {
  const run = (settings?: ClickHouseSettings) => db.query<{ name: string; type: string }>(sql, { ...settings, ...own })
  return run(LIMITS).catch(async (first: unknown) => {
    const code = serverCode(first)
    // The old analyzer does not always quote the query in its error.
    const context = own ? `${first} ${sql}` : String(first)
    if (code === undefined || SERVER_CODES.has(code) || (CONCLUSIVE_CODES.has(code) && !PICKED_NAME[code]?.test(context))) throw first
    // A shortened subquery can fail on its own, so only the full query proves other errors.
    return unlimited(run).catch((second: unknown) => {
      if (first instanceof Error && second instanceof Error && SERVER_CODES.has(serverCode(second) ?? 0)) second.message = `${first.message.trim()} Not confirmed: ${second.message}`
      throw second
    })
  })
}

/** Runs a query without the read limits, for at most 60 seconds. */
function unlimited<T>(run: (settings?: ClickHouseSettings) => Promise<T>): Promise<T> {
  return run({ ...SKIP_IN, max_execution_time: 60 }).catch((error: unknown) => {
    // A user capped below 60 seconds keeps their own limit.
    if (serverCode(error) === SETTING_CONSTRAINT_VIOLATION) return run(SKIP_IN)
    throw error
  })
}

function hasParameters(query: string): boolean {
  const tokens = tokenizeSQL(query).filter((token) => !isTrivia(token))
  return tokens.some((token, i) => token.text === '{' && tokens[i + 2]?.text === ':')
}

/** A call of the parameterized `view` with default values, or undefined if a value could decide which names or types it uses. */
function sampleCall(view: string, query: string): string | undefined {
  // ClickHouse 26.12 hides the arguments for another parameterized view.
  if (query.includes(HIDDEN_SECRET)) return undefined
  const tokens = tokenizeSQL(query).filter((token) => !isTrivia(token))
  const words: string[] = []
  for (const { kind, text } of tokens) {
    const word = kind === 'identifier' ? text.toUpperCase() : ''
    // A view or column can have such a name too. A clause follows the end of an expression.
    const named = FILTERS.includes(word) && (/^[^\w'"`)\]}]/.test(tokens[words.length - 1]?.text ?? '') || [...NO_CALL, 'AS', 'DISTINCT'].includes(words.at(-1) ?? ''))
    words.push(named ? '' : word)
  }
  const values = new Map<string, string>()
  // The clause at each open parenthesis, or CALL in the arguments of a function.
  const clauses = ['FROM']
  for (let i = 0; i < tokens.length; i++) {
    const clause = clauses.at(-1) ?? ''
    const [token, name, colon, type] = tokens.slice(i, i + 4)
    if (token?.text === '{' && name && colon?.text === ':' && type) {
      if (!FILTERS.includes(clause) || !clauses.every((outer) => [...FILTERS, 'FROM', 'JOIN'].includes(outer)) || type.text === 'Identifier') return undefined
      while (tokens[i] && tokens[i]?.text !== '}') i++
      values.set(name.text, `${quoteIdentifier(name.text)} = defaultValueOfTypeName(${stringLiteral(query.slice(type.start, tokens[i]?.start))})`)
    } else if (token?.text === '(' || token?.text === '[') {
      const before = tokens[i - 1]
      const call = token.text === '[' || before?.kind === 'quoted_identifier' || (before?.kind === 'identifier' && !NO_CALL.includes(words[i - 1] ?? ''))
      clauses.push(call ? 'CALL' : clause)
    } else if (token?.text === ')' || token?.text === ']') clauses.pop()
    else if (words[i] === 'AS' && FILTERS.includes(clause)) return undefined
    else if (CLAUSES.includes(words[i] ?? '') && clause !== 'CALL') clauses[clauses.length - 1] = words[i] ?? ''
  }
  return `${view}(${[...values.values()].join(', ')})`
}

/** Whether the error is about a name or a type, which the value of a parameter that only filters or limits rows cannot cause. */
function anyValueCauses(error: unknown): boolean {
  const code = serverCode(error) ?? 0
  // UNKNOWN_TABLE, UNKNOWN_DATABASE
  return CONCLUSIVE_CODES.has(code) || code === 60 || code === 81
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
