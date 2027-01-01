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

const EVERY_QUERY: ClickHouseSettings = {
  // EXPLAIN runs an IN subquery to look up its values in the primary key, or to filter by it before it reads other columns.
  use_index_for_in_with_subqueries: 0,
  optimize_move_to_prewhere: 0,
  // The query cache rejects any overflow mode but 'throw'.
  use_query_cache: 0,
  describe_include_subcolumns: 0,
  print_pretty_type_names: 0,
  // A user's profile can set a default LIMIT.
  limit: '0',
  // With 'break', a query that reaches a limit returns a partial result.
  timeout_overflow_mode: 'throw',
  timeout_overflow_mode_leaf: 'throw',
  result_overflow_mode: 'throw',
  // These make EXPLAIN refuse a query that would be slow, before it gets to the join keys.
  force_primary_key: 0,
  force_index_by_date: 0,
  force_optimize_projection: 0,
  force_optimize_projection_name: '',
  force_optimize_skip_unused_shards: '0',
}
// DESCRIBE and EXPLAIN run subqueries. These stop each one after its first block, for MergeTree a granule per part.
const SHORT: ClickHouseSettings = {
  ...EVERY_QUERY,
  max_threads: 1,
  max_block_size: '1',
  max_rows_to_read: '1',
  read_overflow_mode: 'break',
  // For a view whose own SETTINGS raise max_rows_to_read.
  max_bytes_to_read: '1',
}
/** Not for a shortened query, whose subqueries are partial anyway: an error would hide what else is wrong. */
const FULL: ClickHouseSettings = {
  ...EVERY_QUERY,
  read_overflow_mode_leaf: 'throw',
  group_by_overflow_mode: 'throw',
  sort_overflow_mode: 'throw',
  set_overflow_mode: 'throw',
  join_overflow_mode: 'throw',
  distinct_overflow_mode: 'throw',
  transfer_overflow_mode: 'throw',
}
/** A full run reads everything or fails. The second one is for a user whose read limits are capped. 0 would lift that cap. */
const WHOLE_READS: ClickHouseSettings[] = [
  { max_rows_to_read: '18446744073709551615', max_bytes_to_read: '18446744073709551615' },
  { read_overflow_mode: 'throw' },
]
const MAX_SECONDS = 60
const SETTINGS_LOCKED = 'Trying views needs a user who may change query settings (readonly = 2 is enough, readonly = 1 is not). A locked setting such as max_threads, max_execution_time locked at 0, or force_data_skipping_indices prevents it.'

/** The settings for this user's queries, each with a time limit. */
interface Limits {
  /** Stops every subquery after its first block. The same as `full` for a view whose subqueries fail that way. */
  short: ClickHouseSettings
  full: ClickHouseSettings
  /** Whether the old analyzer runs the query. */
  old: boolean
}

const EMPTY_LIST_OF_COLUMNS_QUERIED = 51
const NO_COMMON_TYPE = 386
const SETTING_CONSTRAINT_VIOLATION = 452
const ACCESS_DENIED = 497
const QUERY_NOT_ALLOWED = 620
const REJECTED_LOGIN_CODES = [194, 293, 516]
/**
 * Server conditions that can pass within seconds, so the view is tried again: timeouts, too many queries, memory,
 * threads, overload, a shutdown, network, storage and Keeper. 373 is a session that a dropped request still locks.
 */
const TEMPORARY_CODES = [86, 159, 160, 173, 198, 202, 209, 210, 236, 241, 279, 373, 394, 439, 499, 614, 745, 999, 1000]
/** These say nothing about the view. Not temporary: a used up quota, a result limit, a table function that cannot read its source. */
const SERVER_CODES: ReadonlySet<number> = new Set([...TEMPORARY_CODES, ...REJECTED_LOGIN_CODES, 201, 396, 636])
/** A missing source table has these codes too. */
const SOURCE_DOWN: Readonly<Record<number, RegExp>> = {
  156: /mongocxx::.*(?:No suitable servers found|Authentication failed)/,
  519: /(?:^|Not confirmed: )(?!.*There is no table)/s,
}
/** Limits on rows or bytes that stopped a full run. They are the user's, so they say nothing about the view. */
const USER_LIMIT_CODES: ReadonlySet<number> = new Set([158, 191, 307])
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
/** Unlike these, a type error can depend on a parameter's value: ClickHouse skips the rest of `1 OR …`. */
const UNKNOWN_NAME_CODES: ReadonlySet<number> = new Set([46, 47, 60, 81])
const ROW_FILTERS = ['WHERE', 'PREWHERE', 'HAVING', 'QUALIFY', 'LIMIT', 'OFFSET']
const CLAUSES = [...ROW_FILTERS, 'SELECT', 'WITH', 'FROM', 'JOIN', 'ON', 'USING', 'GROUP', 'ORDER', 'BY', 'WINDOW', 'SETTINGS', 'UNION', 'INTERSECT', 'EXCEPT']
const NOT_FUNCTIONS = [...CLAUSES, 'AND', 'OR', 'NOT', 'IN', 'LIKE', 'ILIKE']
const ROW_FILTER_AS_NAME = new RegExp(`(?:[^\\s\\w'"\`)\\]{}]|\\b(?:${[...NOT_FUNCTIONS, 'AS', 'DISTINCT'].join('|')}))\\s*\\b(?:${ROW_FILTERS.join('|')})\\b`, 'i')
/** How ClickHouse refuses a cast between two types whatever the value. */
const NO_CAST_CODES: ReadonlySet<number> = new Set([43, 44, 48, 53, 70])

/**
 * Tries every view and materialized view in `definitions` on the live server, without writing or refreshing any.
 * With `pending` migrations, a view the server lacks is not broken: one of them may create it.
 * Views that a temporary server condition stopped are tried again once all others are done.
 */
export async function checkViews(db: ClickHouseExecutor, definitions: readonly SchemaDefinition[], { pending = false, wait = (seconds: number): Promise<unknown> => sleep(seconds * 1000) } = {}): Promise<ViewCheck> {
  const views = definitions
    .flatMap((def) => (def.kind === 'view' || def.kind === 'materialized_view' ? [{ kind: def.kind, database: def.database, name: def.name, key: `${def.database}.${def.name}` }] : []))
    .sort((a, b) => compareCodePoints(a.key, b.key))
  const result: ViewCheck = { checked: 0, broken: [], notChecked: [] }
  if (views.length === 0) return result
  let live: Map<string, IntrospectedView> | undefined
  let limits: Limits | undefined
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
        limits = await findLimits(db)
        if (!limits) return { ...result, notChecked: views.map(({ key }) => ({ view: key, reason: 'settings_locked', error: SETTINGS_LOCKED })) }
        const { full } = limits
        const details = await listViewDetails({ query: (sql) => db.query(sql, full) }, [...new Set(views.map((view) => view.database))], new Set(views.map((view) => view.key)))
        live = new Map(details.map((view) => [`${view.database}.${view.name}`, view]))
      }
    } catch (failure) {
      if (failure instanceof SQLDecodingError || !isServerError(failure, true)) throw failure
      result.notChecked = views.map(({ key }) => ({ view: key, reason: 'server_error', error: errorText(failure) }))
      if (isTemporary(failure)) left = batch
      continue
    }
    if (!limits) break
    for (const view of batch) {
      if (Date.now() > deadline) break
      result.notChecked = result.notChecked.filter((entry) => entry.view !== view.key)
      await checkView(db, limits, view, live.get(view.key), pending, result, left)
    }
  }
  for (const list of [result.broken, result.notChecked]) list.sort((a, b) => compareCodePoints(a.view, b.view))
  return result
}

/** The strictest settings the server accepts from this user, or undefined if a full run could have no time limit or read only a part. */
async function findLimits(db: ClickHouseExecutor): Promise<Limits | undefined> {
  const locked = (error: unknown) => {
    // 164: READONLY
    if (![164, SETTING_CONSTRAINT_VIOLATION].includes(serverCode(error) ?? 0)) throw error
    return undefined
  }
  const rows = await db.query<{ analyzer: boolean | number; forced: string; value: string; min: string | null; max: string | null }>("SELECT getSetting('allow_experimental_analyzer') AS analyzer, getSetting('force_data_skipping_indices') AS forced, value, min, max FROM system.settings WHERE name = 'max_execution_time'", SHORT).catch(locked)
  // Like the other force settings, it can hide a broken join, but ClickHouse does not accept an empty value for it.
  if (!rows || rows[0]?.forced) return undefined
  const [value, min, max] = [rows[0]?.value, rows[0]?.min, rows[0]?.max].map(Number)
  const own = value || MAX_SECONDS
  // A locked value may have no min or max, so it is the second attempt.
  for (const max_execution_time of new Set([Math.max(min || 0, Math.min(own, max || MAX_SECONDS, MAX_SECONDS)), own])) {
    for (const reads of WHOLE_READS) {
      const full = { ...FULL, ...reads, max_execution_time }
      if (await db.query('SELECT 1', full).catch(locked)) return { short: { ...SHORT, max_execution_time }, full, old: Number(rows[0]?.analyzer) !== 1 }
    }
  }
  return undefined
}

type ExpectedView = Pick<IntrospectedView, 'kind' | 'database' | 'name'> & { key: string }

/** Adds the view's verdict to `result`, and the view to `retry` if a temporary server condition stopped it. */
async function checkView(
  db: ClickHouseExecutor,
  limits: Limits,
  expected: ExpectedView,
  live: IntrospectedView | undefined,
  pending: boolean,
  result: ViewCheck,
  retry: ExpectedView[]
): Promise<void> {
  const { kind, database, name, key } = expected
  const view = renderQualifiedName(database, name)
  const addReplaced = () => {
    const error = `The server has another object, such as a table, instead of this ${kind.replace('_', ' ')}.`
    if (pending) result.notChecked.push({ view: key, reason: 'not_created', error })
    else {
      result.checked++
      result.broken.push({ view: key, error })
    }
  }
  if (live && live.kind !== kind) return addReplaced()
  const parameterized = live?.kind === 'view' && hasParameters(live.query)
  const sample = parameterized && !limits.old && callWithDefaults(view, live.query)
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
    if (sample) await confirmed(db, `DESCRIBE (SELECT * FROM ${sample})`, limits, UNKNOWN_NAME_CODES)
    else error = live?.kind === 'materialized_view' ? await planQuery(db, limits, live.query, live.to) : await planQuery(db, limits, `SELECT ${live ? '*' : '1'} FROM ${view}`)
    // ClickHouse lists every object that a user may read.
    if (!live) return addReplaced()
    result.checked++
    if (error) result.broken.push({ view: key, error })
  } catch (failure) {
    const code = serverCode(failure)
    const text = errorText(unwrapRejectedLogin(failure))
    const error = isRejectedLogin(failure) && isServerError(failure) ? `A source of this view rejects the login: ${text.split('\n')[0]}` : text
    // A parameterized view reports this even to a user without grants, who cannot see its query.
    if (code === EMPTY_LIST_OF_COLUMNS_QUERIED && (!live?.query || mayHideParameters(live.query))) result.notChecked.push({ view: key, reason: 'parameterized' })
    // The view's query sets something this user may not change.
    else if (code === ACCESS_DENIED || code === SETTING_CONSTRAINT_VIOLATION) result.notChecked.push({ view: key, reason: 'access_denied', error })
    // UNKNOWN_TABLE, UNKNOWN_DATABASE
    else if (pending && !live && (code === 60 || code === 81)) result.notChecked.push({ view: key, reason: 'not_created', error })
    else if (isServerError(failure, true)) {
      result.notChecked.push({ view: key, reason: 'server_error', error })
      if (isTemporary(failure)) retry.push(expected)
    } else if (sample && !UNKNOWN_NAME_CODES.has(code ?? 0)) {
      result.notChecked.push({ view: key, reason: 'parameterized' })
    } else {
      result.checked++
      result.broken.push({ view: key, error })
    }
  }
}

/** Plans `query` and returns why its output does not fit into the target `to`, if so. */
async function planQuery(db: ClickHouseExecutor, limits: Limits, query: string, to?: { database: string; name: string }, switched = false): Promise<string | undefined> {
  let outputs: { name: string; type: string }[]
  try {
    const described = await confirmed(db, `DESCRIBE (${query})`, limits)
    outputs = described.rows
    // A subquery that fails when it is shortened would fail in every other query too, and hide what else is wrong.
    if (described.full) limits = { ...limits, short: limits.full }
  } catch (error) {
    if (switched || !(error instanceof Error && error.message.includes("_analyzer' is changed in the subquery"))) throw error
    // Before 26.12, a query that picks the other analyzer for itself needs it for the whole statement.
    const analyzer: ClickHouseSettings = { allow_experimental_analyzer: limits.old ? 1 : 0 }
    return planQuery(db, { short: { ...limits.short, ...analyzer }, full: { ...limits.full, ...analyzer }, old: !limits.old }, query, to, true)
  }
  const { short, full, old } = limits
  const explain = (sql: string[] = []) => `EXPLAIN SELECT ${['*', ...sql].join(', ')} FROM (${query})`
  // DESCRIBE accepts join keys without a common type, EXPLAIN does not. Its other errors can come from a
  // working view, such as a materialized view on a Kafka table, which a SELECT may not read.
  // The old analyzer's DESCRIBE does not look inside views and IN subqueries, its EXPLAIN does.
  const plan = () => (old ? confirmed(db, explain(), limits) : db.query(explain(), short)).catch((error: unknown) => {
    const code = serverCode(error)
    if (old ? code !== QUERY_NOT_ALLOWED : code === NO_COMMON_TYPE || isServerError(error, short === full)) throw error
  })
  const target = to && renderQualifiedName(to.database, to.name)
  const columns = target ? (await db.query<{ name: string; type: string; default_type: string }>(`DESCRIBE TABLE ${target}`, short).catch(async (error: unknown) => {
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
  const failure = (sql: string[], settings: ClickHouseSettings, nulls?: ClickHouseSettings) =>
    db.query(`DESCRIBE (SELECT ${['*', ...sql].join(', ')} FROM (${query}))`, { ...settings, ...nulls }).then(() => 0, (error: unknown) => {
      if (isServerError(error, settings === full)) throw error
      return serverCode(error) ?? 0
    })
  const all = casts.map((cast) => cast.sql)
  // join_use_nulls changes the type of an aggregate state, and the user who inserts can have the other value.
  const fails = async (settings: ClickHouseSettings) => {
    const first = await failure(all, settings, { join_use_nulls: 0 })
    const second = first && await failure(all, settings, { join_use_nulls: 1 })
    return second !== 0 && (NO_CAST_CODES.has(first) || NO_CAST_CODES.has(second))
  }
  const rejected: string[] = []
  if (!all.length || !(await db.query(explain(all), short).then(() => true, () => false))) {
    // A shortened subquery can fail on its own, or return a value that changes an output's type.
    if (all.length && (short === full || (await fails(short) && !(await failure([], short)))) && await fails(full)) {
      const unshortened = await db.query<{ name: string; type: string }>(`DESCRIBE (${query})`, full)
      for (const { name, from, to: type, sql } of casts) {
        const actual = unshortened.find((output) => output.name === name)?.type ?? from
        // Casting a default value of the actual type spares another full query.
        const cast = actual === from ? sql : `_CAST(materialize(defaultValueOfTypeName(${stringLiteral(actual)})), ${stringLiteral(type)})`
        if (NO_CAST_CODES.has(await failure([cast], short))) rejected.push(`${JSON.stringify(name)} (${actual} does not convert to ${type})`)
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

/** Runs `sql` with the short limits, and in full if they could have caused its error. */
async function confirmed(db: ClickHouseExecutor, sql: string, { short, full, old }: Limits, worthConfirming?: ReadonlySet<number>): Promise<{ rows: { name: string; type: string }[]; full: boolean }> {
  const run = async (settings: ClickHouseSettings) => ({ rows: await db.query<{ name: string; type: string }>(sql, settings), full: settings === full })
  return run(short).catch(async (first: unknown) => {
    const code = serverCode(first)
    // The old analyzer does not always quote the query in its error.
    const context = old ? `${first} ${sql}` : String(first)
    if (short === full || code === undefined || isServerError(first) || (CONCLUSIVE_CODES.has(code) && !PICKED_NAME[code]?.test(context))) throw first
    if (worthConfirming && !worthConfirming.has(code) && !USER_LIMIT_CODES.has(code)) throw first
    // A shortened subquery can fail on its own, so only the full query proves other errors.
    return run(full).catch((second: unknown) => {
      const answer = unwrapRejectedLogin(second)
      if (first instanceof Error && answer instanceof Error && serverCode(second) !== undefined && isServerError(second, true)) {
        const shortError = first.message.trim()
        answer.message = `${isRejectedLogin(second) ? shortError.split('\n')[0] : shortError} Not confirmed: ${answer.message}`
      }
      throw second
    })
  })
}

function hasParameters(query: string): boolean {
  const tokens = tokenizeSQL(query).filter((token) => !isTrivia(token))
  return tokens.some((token, i) => token.text === '{' && tokens[i + 2]?.text === ':')
}

/** ClickHouse 26.12 hides the arguments of a parameterized view that the query reads. */
function mayHideParameters(query: string): boolean {
  return query.includes(HIDDEN_SECRET)
}

function callWithDefaults(view: string, query: string): string | undefined {
  if (mayHideParameters(query) || ROW_FILTER_AS_NAME.test(query)) return undefined
  const tokens = tokenizeSQL(query).filter((token) => !isTrivia(token))
  const words = tokens.map(({ kind, text }) => (kind === 'identifier' ? text.toUpperCase() : ''))
  const values = new Map<string, string>()
  const enclosing = ['FROM']
  for (let i = 0; i < tokens.length; i++) {
    const clause = enclosing.at(-1) ?? ''
    const [token, name, colon, type] = tokens.slice(i, i + 4)
    if (token?.text === '{' && name && colon?.text === ':' && type) {
      const onlyFiltersRows = ROW_FILTERS.includes(clause) && enclosing.every((outer) => [...ROW_FILTERS, 'FROM', 'JOIN'].includes(outer))
      if (!onlyFiltersRows || type.text === 'Identifier') return undefined
      while (tokens[i] && tokens[i]?.text !== '}') i++
      values.set(name.text, `${quoteIdentifier(name.text)} = defaultValueOfTypeName(${stringLiteral(query.slice(type.start, tokens[i]?.start))})`)
    } else if (token?.text === '(' || token?.text === '[') {
      const before = tokens[i - 1]
      const isArgument = token.text === '[' || before?.kind === 'quoted_identifier' || (before?.kind === 'identifier' && !NOT_FUNCTIONS.includes(words[i - 1] ?? ''))
      enclosing.push(isArgument ? 'FUNCTION' : clause)
    } else if (token?.text === ')' || token?.text === ']') enclosing.pop()
    else if (words[i] === 'AS' && ROW_FILTERS.includes(clause)) return undefined
    else if (CLAUSES.includes(words[i] ?? '') && clause !== 'FUNCTION') enclosing[enclosing.length - 1] = words[i] ?? ''
  }
  return `${view}(${[...values.values()].join(', ')})`
}

/** `full`: a shortened query can exceed a limit that the full one does not, so only a full run's row limits count. */
function isServerError(error: unknown, full = false): boolean {
  const code = serverCode(error)
  return code === undefined || SERVER_CODES.has(code) || (full && USER_LIMIT_CODES.has(code)) || Boolean(SOURCE_DOWN[code]?.test(errorText(unwrapRejectedLogin(error))))
}

function isTemporary(error: unknown): boolean {
  const code = serverCode(error) ?? 0
  return !isRejectedLogin(error) && isServerError(error) && (TEMPORARY_CODES.includes(code) || !SERVER_CODES.has(code))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.trim() : String(error)
}

function unwrapRejectedLogin(error: unknown): unknown {
  return error instanceof Error && error.cause ? error.cause : error
}

function isRejectedLogin(error: unknown): boolean {
  return unwrapRejectedLogin(error) !== error
}

/** The ClickHouse error code, or undefined for another error, such as a lost connection. */
function serverCode(error: unknown): number | undefined {
  const answer = unwrapRejectedLogin(error)
  const code = answer instanceof Error && 'code' in answer ? String(answer.code) : ''
  return /^\d+$/.test(code) ? Number(code) : undefined
}
