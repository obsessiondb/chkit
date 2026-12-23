import { isMergeTreeEngine } from './engine.js'
import { quoteIdentifier } from './identifier.js'
import { keyClauseFingerprint, normalizeKeyColumns, splitTopLevelComma } from './key-clause.js'
import type { TableDefinition } from './model-types.js'
import { identifierName, isTrivia, tokenizeSQL } from './sql-lexer.js'
import { normalizeSQLFragment } from './sql-normalizer.js'
import { stripWrappingParens } from './sql-scan.js'
import { settingValueFingerprint } from './table-settings.js'

export function normalizeSamplingExpression(value: string, columns?: ReadonlySet<string>): string {
  if (columns?.has(value.trim())) return value.trim()
  let sql = normalizeSQLFragment(value, { escapeQuotedWhitespace: true })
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
    const sample = samplingFingerprint(quote(expression))
    if (!keys.some((key) => samplingFingerprint(key) === sample)) {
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
  const type = normalizeSQLFragment(column.type)
  if (column.nullable || !/^(?:UInt(?:8|16|32|64)|Bool(?:ean)?|BIT|SET|YEAR|(?:(?:TINYINT|SMALLINT|MEDIUMINT|INT1|INT|INTEGER|BIGINT) )?UNSIGNED)$/i.test(type)) {
    return `requires an unsigned integer (UInt8 through UInt64), got ${column.type} for "${name}"`
  }
  return undefined
}

// ClickHouse compares the parsed expression, even when system.tables keeps
// different spellings for the two keys, e.g. modulo(id, 8) and id % 8.
const arithmetic = new Map([['%', 'modulo'], ['+', 'plus'], ['-', 'minus'], ['*', 'multiply'], ['/', 'divide']])

export function samplingFingerprint(key: string): string {
  const sql = normalizeSamplingExpression(key)
  const tokens = tokenizeSQL(sql).filter(token => !isTrivia(token))
  const [left, operator, right] = tokens
  const fn = operator && arithmetic.get(operator.text)
  if (tokens.length === 3 && left && fn && right) {
    return keyClauseFingerprint(`${fn}(${left.text}, ${right.text})`)
  }
  return keyClauseFingerprint(sql)
}
