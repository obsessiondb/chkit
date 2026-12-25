import { findTopLevelSQLPattern, identifierName, isTrivia, tokenizeSQL } from '@chkit/core'

import type { ClickHouseExecutor } from './index.js'
import { decodeSQL, SQLDecodingError, storedSQL, type StoredSQL } from './sql-transport.js'
import { expandSQLUDFs, parseSQLUDF, type SQLUDF } from './sql-udf.js'
import { foldWithAliases } from './with-alias.js'

function quoteLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
}

const SELECT_LIST_PREFIX = /^SELECT\s+0,\s*([\s\S]+)$/i
const SELECT_PREFIX = /^SELECT\s+([\s\S]+)$/i

function stripPrefix(formatted: string, prefix: RegExp): string | null {
  return formatted.match(prefix)?.[1]?.trim() ?? null
}

// Keep each batched query well under ClickHouse's default max_query_size
// (262144 bytes) so a large schema doesn't overflow a single query — which would
// throw and silently drop the whole run back to string comparison.
const MAX_BATCH_LITERAL_BYTES = 128_000

function batchFragments(fragments: readonly string[]): string[][] {
  const batches: string[][] = []
  let current: string[] = []
  let size = 0
  for (const fragment of fragments) {
    const cost = quoteLiteral(fragment).length + 2 // literal + ", " separator
    if (current.length > 0 && size + cost > MAX_BATCH_LITERAL_BYTES) {
      batches.push(current)
      current = []
      size = 0
    }
    current.push(fragment)
    size += cost
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/** One row of `system.functions` as used for name normalization. */
export interface FunctionRegistryRow {
  name: string
  case_insensitive: number | boolean
  alias_to: string
  create_query?: string
}

/**
 * Case-resolution rules for function names, derived from `system.functions`.
 * `exact` maps every registered name to its canonical form (`alias_to` when
 * set, else the name itself); `insensitive` does the same keyed by lowercased
 * name, but only for names ClickHouse resolves case-insensitively.
 */
export interface FunctionRegistry {
  sqlUdfs: ReadonlyMap<string, SQLUDF>
  exact: ReadonlyMap<string, string>
  insensitive: ReadonlyMap<string, string>
}

export function buildFunctionRegistry(rows: readonly FunctionRegistryRow[]): FunctionRegistry {
  const sqlUdfs = new Map<string, SQLUDF>()
  const exact = new Map<string, string>()
  const insensitive = new Map<string, string>()
  for (const row of rows) {
    const definition = parseSQLUDF(row.create_query ?? '')
    if (definition) sqlUdfs.set(row.name, definition)
    const canonical = row.alias_to || row.name
    exact.set(row.name, canonical)
    if (row.case_insensitive) insensitive.set(row.name.toLowerCase(), canonical)
  }
  return { exact, insensitive, sqlUdfs }
}

/**
 * Load the server's function-name resolution rules once for a canonicalize
 * run. A view written with `FLOOR` or `LCASE` is stored as `floor` / `lower`,
 * while user-defined (case-sensitive) functions stay as written — only
 * `system.functions` tells the two apart (#729 review). If the registry
 * cannot be read, names are left as written: no normalization is safer than
 * lowercasing case-sensitive names.
 */
async function loadFunctionRegistry(
  executor: ClickHouseExecutor,
  onUnavailable?: (error: unknown) => void
): Promise<FunctionRegistry> {
  try {
    const rows = await executor.query<FunctionRegistryRow>(
      "SELECT name, case_insensitive, alias_to, if(isValidUTF8(create_query), create_query, '') AS create_query FROM system.functions"
    )
    return buildFunctionRegistry(rows)
  } catch (error) {
    onUnavailable?.(error)
    return buildFunctionRegistry([])
  }
}

/**
 * Resolve every function-call name in a SQL fragment the way ClickHouse does
 * when it stores a query (#729): a registered name rewrites to its canonical
 * form (`CEILING` -> `ceil`, `LCASE` -> `lower`), an unregistered or
 * case-sensitive name keeps its written form — so `rv_f` and `RV_f` still
 * compare different, and drift output keeps readable case (`toUnixTimestamp`).
 * Only an identifier followed by `(` is a call, and only when it is not
 * qualified by a dot: `analytics.FLOOR` names a parameterized view, and
 * ClickHouse normalizes the whole compound name, not its last part — leaving
 * it as written keeps two differently-cased views distinct. Strings, quoted
 * identifiers, comments and plain names keep their case.
 */
export function normalizeFunctionNames(sql: string, registry: FunctionRegistry): string {
  const tokens = tokenizeSQL(sql)
  let out = ''
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined) continue
    let text = token.text
    if (token.kind === 'identifier') {
      let previous = i - 1
      let preceding = tokens[previous]
      while (preceding !== undefined && isTrivia(preceding)) {
        previous -= 1
        preceding = tokens[previous]
      }
      let next = i + 1
      let following = tokens[next]
      while (following !== undefined && isTrivia(following)) {
        next += 1
        following = tokens[next]
      }
      if (preceding?.text !== '.' && following?.text === '(') {
        text = registry.exact.get(text) ?? registry.insensitive.get(text.toLowerCase()) ?? text
      }
    }
    out += text
  }
  return out
}

interface FormatOptions {
  onInvalidSQL?: (error: Error, fragment: string) => void
  wrap: boolean
  storedQueryPairs?: ReadonlyArray<readonly [string, string]>
}

/**
 * Create a formatter for one drift check. Its expression and query batches
 * share one function registry, loaded on the first nonempty batch. The server
 * rewrites expressions on the way in — spacing, operator precedence parens,
 * `INTERVAL n UNIT` → `toIntervalUnit(n)` — which no local string normalizer can
 * reproduce (#195). Function-call names are then resolved through the server's
 * `system.functions` registry, since the server canonicalizes their case and
 * aliases on write but the formatter does not (#729).
 *
 * `storedQueryPairs` additionally analyzes differing view queries through the
 * server storage rewrite path. Unavailable analysis retains both formatted forms.
 *
 * `wrap` distinguishes a scalar expression (wrapped as `SELECT 0, <expr>`, prefix
 * stripped back off; after `0,` a leading `all` or `distinct` column is not read
 * as the SELECT modifier) from a full statement (formatted as-is). A scalar
 * that does not parse there (a bare `from` column) is retried as `SELECT <expr>`.
 * Each batch uses `formatQuerySingleLineOrNull`, which yields
 * NULL for a fragment it can't parse rather than failing the whole batch — those
 * are simply left out of the map so the caller falls back to string comparison.
 *
 * Each call maps nonempty, successfully formatted fragments to their canonical SQL.
 */
export function createSqlFormatter(executor: ClickHouseExecutor, onRegistryUnavailable?: (error: unknown) => void) {
  let registry: Promise<FunctionRegistry> | undefined
  const getRegistry = () => registry ??= loadFunctionRegistry(executor, onRegistryUnavailable)
  return (fragments: readonly string[], options: FormatOptions) =>
    canonicalize(executor, fragments, options, getRegistry)
}

/** Format a single batch. Use {@link createSqlFormatter} to share the registry across batches. */
export function canonicalizeSqlFragments(
  executor: ClickHouseExecutor,
  fragments: readonly string[],
  options: FormatOptions & { onRegistryUnavailable?: (error: unknown) => void }
): Promise<Map<string, string>> {
  return createSqlFormatter(executor, options.onRegistryUnavailable)(fragments, options)
}

async function canonicalize(
  executor: ClickHouseExecutor,
  fragments: readonly string[],
  options: FormatOptions,
  getRegistry: () => Promise<FunctionRegistry>
): Promise<Map<string, string>> {
  const unique = [...new Set(fragments.map((fragment) => fragment.trim()).filter((f) => f.length > 0))]
  if (unique.length === 0) return new Map()

  const registry = await getRegistry()
  if (!options.wrap) {
    const result = await formatFragments(executor, unique, `formatQuerySingleLineOrNull(fragment)`, null, registry, options.onInvalidSQL)
    await normalizeStoredQueryPairs(executor, options.storedQueryPairs ?? [], result, registry)
    return result
  }

  const result = await formatFragments(
    executor,
    unique,
    `formatQuerySingleLineOrNull('SELECT 0, ' || fragment)`,
    SELECT_LIST_PREFIX,
    registry,
    options.onInvalidSQL
  )
  const rest = unique.filter((fragment) => !result.has(fragment) && !startsWithSelectModifier(fragment))
  const bare = await formatFragments(
    executor,
    rest,
    `formatQuerySingleLineOrNull('SELECT ' || fragment)`,
    SELECT_PREFIX,
    registry,
    options.onInvalidSQL
  )
  for (const [fragment, canonical] of bare) result.set(fragment, canonical)
  return result
}

// Right after a bare SELECT, a leading `all` or `distinct` reads as the
// modifier (`SELECT all from` formats as `SELECT from`), so such a fragment is
// not retried there and falls back to text comparison.
function startsWithSelectModifier(fragment: string): boolean {
  const first = tokenizeSQL(fragment).find((token) => !isTrivia(token))
  return first?.kind === 'identifier' && ['all', 'distinct'].includes(first.text.toLowerCase())
}

async function formatFragments(
  executor: ClickHouseExecutor,
  unique: readonly string[],
  formatCall: string,
  prefix: RegExp | null,
  registry: FunctionRegistry,
  onInvalidSQL?: (error: Error, fragment: string) => void
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  for (const batch of batchFragments(unique)) {
    const arrayLiteral = batch.map(quoteLiteral).join(', ')
    const rows = await executor.query<{ formatted: Array<StoredSQL | [null, null]> }>(
      `SELECT arrayMap(f -> ${storedSQL('f')}, arrayMap(fragment -> ${formatCall}, [${arrayLiteral}])) AS formatted`
    )
    const formatted = rows[0]?.formatted ?? []
    for (let i = 0; i < batch.length; i += 1) {
      const raw = batch[i]
      const field = formatted[i]
      if (raw === undefined || field === undefined || field[0] === null) continue
      let value: string
      try {
        value = decodeSQL(field, 'formatted SQL')
      } catch (error) {
        if (!(error instanceof SQLDecodingError) || !onInvalidSQL) throw error
        onInvalidSQL(error, raw)
        continue
      }
      const canonical = prefix ? stripPrefix(value, prefix) : value.trim()
      if (canonical) result.set(raw, normalizeFunctionNames(canonical, registry))
    }
  }
  return result
}

// Normalize each formatted query once, independently of which view pairs use
// it. Pair-dependent rewrites can invalidate a previously matching shared query.
async function normalizeStoredQueryPairs(
  executor: ClickHouseExecutor,
  pairs: ReadonlyArray<readonly [string, string]>,
  result: Map<string, string>,
  registry: FunctionRegistry
): Promise<void> {
  const original = new Map(result)
  const candidates = new Map<string, string>()
  for (const query of pairs.flat()) {
    const canonical = original.get(query.trim())
    if (!canonical || candidates.has(canonical)) continue
    const expanded = expandSQLUDFs(canonical, registry.sqlUdfs)
    if (expanded !== undefined && (expanded !== canonical || hasWithClause(canonical))) candidates.set(canonical, expanded)
  }
  if (candidates.size === 0) return
  try {
    const formatted = await formatFragments(executor, [...new Set(candidates.values())], 'formatQuerySingleLineOrNull(fragment)', null, registry)
    const normalized = new Map<string, string>()
    const explained = new Map<string, string>()
    for (const [canonical, expanded] of candidates) {
      const query = formatted.get(expanded)
      if (!query) continue
      const value = foldWithAliases(query)
      normalized.set(canonical, value)
      if (!hasWithClause(value) || explained.has(value)) continue
      try {
        if (executor.explainSyntax) {
          const text = await executor.explainSyntax(value)
          if (text) explained.set(value, text)
          continue
        }
        // A custom executor's JSON cannot distinguish replacement characters from invalid bytes.
        const rows = await executor.query<{ explain: string }>(`EXPLAIN SYNTAX oneline=1 ${value}`)
        const text = rows.map((row) => row.explain).join('\n').trim()
        if (text && !text.includes('\uFFFD')) explained.set(value, text)
      } catch {
        // The valid scalar expansion remains usable when analysis is unavailable.
      }
    }
    const syntax = await formatFragments(executor, [...new Set(explained.values())], 'formatQuerySingleLineOrNull(fragment)', null, registry)
    for (const [canonical, value] of normalized) {
      const explanation = explained.get(value)
      const formatted = explanation && syntax.get(explanation)
      if (formatted) normalized.set(canonical, stripGeneratedAliases(value, formatted))
    }
    for (const [raw, canonical] of original) {
      const value = normalized.get(canonical)
      if (value) result.set(raw, value)
    }
  } catch {
    // Keep the original formatter results if the server cannot reformat.
  }
}

// ClickHouse 24.3 assigns a fresh number to an unnamed IN subquery on
// every EXPLAIN. Keep any name the input declares or references.
function stripGeneratedAliases(query: string, explained: string): string {
  if (explained.includes('__scalarSubqueryResult')) {
    const restored = restoreScalars(query, explained)
    if (restored === undefined) return repeatExplainedWith(query, explained)
    explained = restored
  }
  if (!explained.includes(' AS _subquery')) return explained
  const names = new Set(tokenizeSQL(query).map(identifierName))
  const tokens = tokenizeSQL(explained).filter((token) => !isTrivia(token))
  let result = ''
  let start = 0
  for (const [i, token] of tokens.entries()) {
    const close = tokens[i - 2]
    if (close?.text !== ')' || tokens[i - 1]?.text !== 'AS' || tokens[i + 1]?.text !== ')') continue
    if (!/^_subquery\d+$/.test(token.text) || names.has(token.text)) continue
    result += explained.slice(start, close.end)
    start = token.end
  }
  return result + explained.slice(start)
}

// Older servers replace scalar subqueries with typed placeholders. Restore only
// unambiguous SELECT bodies and direct projections of their names (m AS x).
function restoreScalars(query: string, explained: string): string | undefined {
  const output = tokenizeSQL(explained).filter((token) => !isTrivia(token))
  if (!output.some((token, i) => token.text === '__scalarSubqueryResult' && output[i + 1]?.text === '(')) return explained
  const input = tokenizeSQL(query).filter((token) => !isTrivia(token))
  const bindings = new Map<string, { sql: string; reference?: string } | undefined>()
  const pending = new Set<string>()
  let scalar: { end: number; sql: string } | undefined
  let result = ''
  let start = 0
  for (const tokens of [input, output]) {
    const stack: number[] = []
    for (const [i, token] of tokens.entries()) {
      if (token.text === '(') stack.push(i)
      if (tokens === input && token.text === 'AS') {
        const previous = tokens[i - 1]
        const name = tokens[i + 1]?.text === '(' ? previous : tokens[i + 1]
        const alias = name && identifierName(name)
        if (!alias || !previous) continue
        const direct = ['SELECT', 'DISTINCT', ','].includes(tokens[i - 2]?.text ?? '')
        const reference = direct ? identifierName(previous) : undefined
        const binding = scalar?.end === i - 1 ? scalar : reference ? { sql: previous.text, reference } : undefined
        // ClickHouse may copy a declaration to several branches. A different
        // definition or an unrelated use of the same alias rules out substitution.
        if (bindings.has(alias) && bindings.get(alias)?.sql !== binding?.sql) bindings.set(alias, undefined)
        else bindings.set(alias, binding)
      }
      if (token.text !== ')') continue
      const index = stack.pop()
      if (index === undefined) return undefined
      const before = tokens[index - 1]
      const name = tokens[i + 2]
      const alias = tokens[i + 1]?.text === 'AS' && name ? identifierName(name) : undefined
      if (tokens === input) {
        const first = tokens[index + 1]?.text
        if (first !== 'SELECT' && first !== 'WITH') continue
        if (before && ['AS', 'FROM', 'JOIN', 'IN'].includes(before.text)) continue
        const open = tokens[index]
        if (!open || !alias || !before || !['WITH', 'SELECT', ','].includes(before.text)) return undefined
        scalar = { end: i, sql: query.slice(open.start, token.end) }
        pending.add(alias)
      } else if (before?.text === '__scalarSubqueryResult') {
        if (!alias || /^_subquery\d+$/.test(alias)) return undefined
        const binding = bindings.get(alias)
        if (!binding || before.start < start) return undefined
        const source = binding.reference ? bindings.get(binding.reference) : binding
        if (!source || source.reference) return undefined
        result += explained.slice(start, before.start) + binding.sql
        start = token.end
        pending.delete(alias)
      }
    }
  }
  return pending.size === 0 ? result + explained.slice(start) : undefined
}

// A scalar placeholder loses its body. Mirror only the WITH copies the server
// made, using the original clause so each scalar stays bound to its own alias.
function repeatExplainedWith(query: string, explained: string): string {
  if (!query.startsWith('WITH ') || !explained.startsWith('WITH ')) return query
  const select = findTopLevelSQLPattern(query, /^SELECT /)
  const storedSelect = findTopLevelSQLPattern(explained, /^SELECT /)
  if (!select || !storedSelect) return query
  const prefix = query.slice(0, select.index)
  const storedStart = explained.slice(0, storedSelect.index + storedSelect.length)
  const union = /^UNION (?:ALL|DISTINCT) /
  let input = query
  let result = ''
  while (true) {
    const left = findTopLevelSQLPattern(input, union)
    const right = findTopLevelSQLPattern(explained, union)
    if (!left && !right) return result + input
    if (!left || !right) return query
    const end = left.index + left.length
    const storedEnd = right.index + right.length
    if (input.slice(left.index, end) !== explained.slice(right.index, storedEnd)) return query
    result += input.slice(0, end)
    input = input.slice(end)
    explained = explained.slice(storedEnd)
    if (input.startsWith('SELECT ') && explained.startsWith(storedStart)) result += prefix
  }
}

function hasWithClause(sql: string): boolean {
  return tokenizeSQL(sql).some((token) => token.kind === 'identifier' && token.text.toUpperCase() === 'WITH')
}
