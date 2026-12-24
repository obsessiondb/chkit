import { isMergeTreeEngine } from './engine.js'
import { quoteIdentifier } from './identifier.js'
import { normalizeKeyColumns, splitTopLevelComma, storedKeyFingerprint } from './key-clause.js'
import type { TableDefinition } from './model-types.js'
import { identifierName, sqlTokens, tokenizeSQL } from './sql-lexer.js'
import { normalizeSQLFragment, normalizeStoredSQL, stripSQLComments } from './sql-normalizer.js'
import { stripWrappingParens } from './sql-scan.js'
import { settingValueFingerprint } from './table-settings.js'

export function hasShorthandCast(value: string): boolean {
  return value.includes('::') && tokenizeSQL(value).some(t => t.text === ':' && value[t.end] === ':')
}

export function normalizeSamplingExpression(value: string, columns?: ReadonlySet<string>): string {
  if (columns?.has(value.trim())) return value.trim()
  // ClickHouse can cast the exact tuple or array spelling to String.
  let sql = hasShorthandCast(value) ? stripSQLComments(value) : normalizeStoredSQL(value)
  for (let inner = stripWrappingParens(sql); inner !== sql; inner = stripWrappingParens(sql)) sql = inner
  return sql
}

export function samplingKeyProblem(def: TableDefinition, columns: ReadonlySet<string>): string | undefined {
  if (def.sampleBy === undefined) return undefined
  if (!isMergeTreeEngine(def.engine)) return 'requires a MergeTree-family engine'
  const expression = normalizeSamplingExpression(def.sampleBy, columns)
  if (!expression) return 'requires a nonempty expression'
  const allowOutsideKey = settingValueFingerprint(def.settings?.compatibility_allow_sampling_expression_not_in_primary_key ?? 0) === '1'
  if (!allowOutsideKey) {
    const primary = normalizeKeyColumns(def.primaryKey, columns)
    const entries = primary.length ? primary : normalizeKeyColumns(def.orderBy, columns)
    // Rejoin a function split across entries without splitting a column named `a, b`.
    const quote = (key: string) => columns.has(key) ? quoteIdentifier(key) : key
    const keys = splitTopLevelComma(entries.map(quote).join(', '))
    const sample = quote(expression)
    const matches = (mode: 'planned' | 'membership') => {
      const fingerprint = plannedSamplingFingerprint(sample, mode)
      return keys.some(key => plannedSamplingFingerprint(key, mode) === fingerprint)
    }
    // Before cast-sensitive planning, validation allowed re-quoting, spacing
    // and arithmetic aliases around casts. Keep literal tokens exact on retry.
    if (!matches('planned') && !(hasShorthandCast(sample) && matches('membership'))) {
      return 'must be an element of primaryKey (or orderBy when primaryKey is omitted)'
    }
  }

  const tokens = tokenizeSQL(expression)
  const identifier = tokens.length === 1 && tokens[0] ? identifierName(tokens[0]) : undefined
  const name = columns.has(expression) ? expression : identifier
  if (name === undefined) return undefined
  const column = def.columns.find((item) => item.name === name)
  if (!column) return `references missing column "${name}"`
  if (settingValueFingerprint(def.settings?.check_sample_column_is_correct ?? 1) === '0') return undefined
  // ClickHouse ignores integer display widths, including before UNSIGNED.
  const type = normalizeSQLFragment(column.type)
    .replace(/^(\w+)\s*\(\s*\d+\s*\)\s*(UNSIGNED)?$/i, '$1 $2').trim()
  if (column.nullable || !/^(?:UInt(?:8|16|32|64)|Bool(?:ean)?|BIT|SET|YEAR|(?:(?:TINYINT|SMALLINT|MEDIUMINT|INT1|INT|INTEGER|BIGINT) )?UNSIGNED)$/i.test(type)) {
    return `requires an unsigned integer (UInt8 through UInt64), got ${column.type} for "${name}"`
  }
  return undefined
}

// ClickHouse compares the parsed expression, even when system.tables keeps
// different spellings for the two keys, e.g. modulo(id, 8) and id % 8.
const arithmetic = new Map([['%', 'modulo'], ['+', 'plus'], ['-', 'minus'], ['*', 'multiply'], ['/', 'divide']])

export function samplingFingerprint(key: string): string {
  return storedKeyFingerprint(samplingExpression(key))
}

export function plannedSamplingFingerprint(key: string, mode: 'planned' | 'membership' = 'planned'): string {
  return storedKeyFingerprint(samplingExpression(key, mode === 'membership'), mode)
}

function samplingExpression(key: string, membership = false): string {
  const sql = normalizeSamplingExpression(key)
  let depth = 0
  let operator: { at: number; fn: string } | undefined
  for (const token of sqlTokens(sql)) {
    if (token.kind !== 'punctuation') continue
    if (!membership && token.text === ':' && sql[token.end] === ':') return sql
    if (token.text === '(') depth++
    if (token.text === ')') depth--
    const fn = arithmetic.get(token.text)
    if (depth !== 0 || !fn) continue
    // Leave precedence and unary operators to ClickHouse.
    if (operator || token.start === 0) return sql
    operator = { at: token.start, fn }
  }
  if (!operator) return sql
  const { at, fn } = operator
  return `${fn}(${sql.slice(0, at)}, ${sql.slice(at + 1)})`
}
