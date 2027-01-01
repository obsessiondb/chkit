import { splitTopLevelComma } from './key-clause.js'
import type { ColumnDefaultValue, SQLExpression } from './model.js'
import { type SQLToken, tokenizeSQL } from './sql-lexer.js'
import { stripSQLComments } from './sql-normalizer.js'
import { stripAllWrappingParens } from './sql-scan.js'
import { settingValueFingerprint } from './table-settings.js'

const STRING_LITERAL_RE = /^'((?:[^'\\]|\\[\s\S]|'')*)'$/
// Each digit run has one place to go, so a long failing match cannot backtrack.
const HEREDOC_RE = /^\$([A-Za-z0-9_]*)\$([\s\S]*)\$\1\$$/
const NUMBER_LITERAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
/** Only escapes verified on ClickHouse 26.3; a string with any other escape compares as text. */
const STRING_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '0': '\0', a: '\x07', v: '\v', e: '\x1b',
  '\\': '\\', "'": "'", '"': '"', '`': '`', '/': '/', '=': '=',
}

export const LEGACY_EXPRESSION_PREFIX = 'fn:'

const STRING_LITERAL_TYPE_FAMILIES: ReadonlySet<string> = new Set([
  'STRING', 'FIXEDSTRING', 'ENUM', 'ENUM8', 'ENUM16', 'DYNAMIC',
  'BINARY',
  'BINARY LARGE OBJECT', 'BINARY VARYING', 'BLOB', 'BYTEA', 'CHAR', 'CHAR LARGE OBJECT',
  'CHAR VARYING', 'CHARACTER', 'CHARACTER LARGE OBJECT', 'CHARACTER VARYING', 'CLOB',
  'LONGBLOB', 'LONGTEXT', 'MEDIUMBLOB', 'MEDIUMTEXT', 'NATIONAL CHAR', 'NATIONAL CHAR VARYING',
  'NATIONAL CHARACTER', 'NATIONAL CHARACTER LARGE OBJECT', 'NATIONAL CHARACTER VARYING',
  'NCHAR', 'NCHAR LARGE OBJECT', 'NCHAR VARYING', 'NVARCHAR', 'TEXT', 'TINYBLOB', 'TINYTEXT',
  'VARBINARY', 'VARCHAR', 'VARCHAR2',
])

/** No Bool: ClickHouse rejects unparsable text for it even inside Nullable. */
const NULL_ON_UNPARSABLE_LITERAL_FAMILIES: ReadonlySet<string> = new Set([
  'INT8', 'INT16', 'INT32', 'INT64', 'INT128', 'INT256',
  'UINT8', 'UINT16', 'UINT32', 'UINT64', 'UINT128', 'UINT256',
  'BFLOAT16', 'FLOAT32', 'FLOAT64',
  'DECIMAL', 'DECIMAL32', 'DECIMAL64', 'DECIMAL128', 'DECIMAL256',
  'DATE', 'DATE32', 'DATETIME', 'DATETIME32', 'DATETIME64', 'TIME', 'TIME64',
  'UUID', 'IPV4', 'IPV6',
  'BIGINT', 'BIGINT SIGNED', 'BIGINT UNSIGNED', 'BIT', 'BYTE', 'INT', 'INT SIGNED', 'INT UNSIGNED',
  'INT1', 'INT1 SIGNED', 'INT1 UNSIGNED', 'INTEGER', 'INTEGER SIGNED', 'INTEGER UNSIGNED',
  'MEDIUMINT', 'MEDIUMINT SIGNED', 'MEDIUMINT UNSIGNED', 'SET', 'SIGNED', 'SMALLINT',
  'SMALLINT SIGNED', 'SMALLINT UNSIGNED', 'TINYINT', 'TINYINT SIGNED', 'TINYINT UNSIGNED',
  'UNSIGNED', 'YEAR',
  'DOUBLE', 'DOUBLE PRECISION', 'FLOAT', 'REAL', 'SINGLE', 'DEC', 'FIXED', 'NUMERIC',
  'TIMESTAMP', 'INET4', 'INET6',
])

const LOW_CARDINALITY_REJECTED_FAMILIES: ReadonlySet<string> = new Set([
  'DECIMAL', 'DECIMAL32', 'DECIMAL64', 'DECIMAL128', 'DECIMAL256', 'DEC', 'FIXED', 'NUMERIC',
  'DATETIME64', 'TIME64',
])

const FUNCTION_CALL_START = /^[A-Za-z_][A-Za-z0-9_]*\s*\(/
const LOW_CARDINALITY = /^LowCardinality\s*\(([\s\S]*)\)$/

export type ParsedColumnDefault =
  | { kind: 'expression'; sql: string }
  | { kind: 'literal'; value: string | number | boolean }

/** Canonical definitions spell expressions as `fn:` strings, so read defaults through this function, not from the raw value. */
export function parseColumnDefault(value: ColumnDefaultValue): ParsedColumnDefault {
  if (isSQLExpression(value)) return { kind: 'expression', sql: trimExpression(value.expression) }
  if (typeof value === 'string' && value.startsWith(LEGACY_EXPRESSION_PREFIX)) {
    return { kind: 'expression', sql: trimExpression(value.slice(LEGACY_EXPRESSION_PREFIX.length)) }
  }
  return { kind: 'literal', value }
}

export function canonicalizeColumnDefault(value: ColumnDefaultValue): string | number | boolean {
  const parsed = parseColumnDefault(value)
  return parsed.kind === 'expression' ? `${LEGACY_EXPRESSION_PREFIX}${parsed.sql}` : parsed.value
}

/** Strips comments: a `--` comment would swallow the `,`, COMMENT, CODEC or `;` that follows on the line. */
export function renderDefault(value: ColumnDefaultValue): string {
  const parsed = parseColumnDefault(value)
  if (parsed.kind === 'expression') return stripSQLComments(parsed.sql)
  if (typeof parsed.value === 'string') return `'${parsed.value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
  return String(parsed.value)
}

/** ClickHouse respells literals (`2.`, `'it\'s'`). Undefined when the meaning is not verified: a phantom change is possible, a missed one is not. */
export function literalDefaultFingerprint(sql: string): string | undefined {
  const text = stripAllWrappingParens(sql.trim())
  if (NUMBER_LITERAL_RE.test(text)) return `number:${settingValueFingerprint(text)}`
  // ClickHouse stores a heredoc as a quoted literal.
  const heredoc = HEREDOC_RE.exec(text)
  if (heredoc && !(heredoc[2] ?? '').includes(`$${heredoc[1]}$`)) return `string:${JSON.stringify(heredoc[2])}`
  const body = STRING_LITERAL_RE.exec(text)?.[1]
  if (body === undefined) return undefined
  let value = ''
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i] ?? ''
    if (char === "'") {
      value += "'"
      i += 1
      continue
    }
    if (char !== '\\') {
      value += char
      continue
    }
    const code = body[i + 1] ?? ''
    const hex = /^x([0-7][0-9a-fA-F])/.exec(body.slice(i + 1))?.[1]
    if (hex !== undefined) {
      value += String.fromCharCode(Number.parseInt(hex, 16))
      i += 3
      continue
    }
    const decoded = STRING_ESCAPES[code]
    if (decoded === undefined) return undefined
    value += decoded
    i += 1
  }
  return `string:${JSON.stringify(value)}`
}

export function isSQLExpression(value: unknown): value is SQLExpression {
  return typeof value === 'object' && value !== null && 'expression' in value && typeof value.expression === 'string'
}

/** ClickHouse rejects `Nullable(LowCardinality(T))`. */
export function nullableColumnType(type: string): string {
  const inner = LOW_CARDINALITY.exec(type)?.[1]
  return inner === undefined ? `Nullable(${type})` : `LowCardinality(Nullable(${inner.trim()}))`
}

export function columnTypeAcceptsStringLiteral(type: string): boolean {
  const { family, args } = parseTypeFamily(unwrapColumnType(type))
  if (family === 'SIMPLEAGGREGATEFUNCTION') {
    const valueType = args.at(-1)
    return args.length >= 2 && valueType !== undefined && columnTypeAcceptsStringLiteral(valueType)
  }
  if (family === 'VARIANT') return args.some((member) => columnTypeAcceptsStringLiteral(member))
  return STRING_LITERAL_TYPE_FAMILIES.has(family)
}

export function storesUnparsableLiteralAsNull(type: string): boolean {
  return literalFallsBackToNull(type, false)
}

/** ClickHouse never stores an EPHEMERAL default, so it skips the checks for stored column types. */
export function readsUnparsableEphemeralLiteralAsNull(type: string): boolean {
  const { family, args } = parseTypeFamily(type)
  const [inner] = args
  if (family !== 'LOWCARDINALITY' || args.length !== 1 || inner === undefined) {
    return storesUnparsableLiteralAsNull(type)
  }
  const nullable = parseTypeFamily(inner)
  const [base] = nullable.args
  return (
    nullable.family === 'NULLABLE' &&
    base !== undefined &&
    !LOW_CARDINALITY_REJECTED_FAMILIES.has(parseTypeFamily(base).family) &&
    storesUnparsableLiteralAsNull(inner)
  )
}

export function startsWithFunctionCall(value: string): boolean {
  return FUNCTION_CALL_START.test(value.trim())
}

/** ClickHouse reads `#` as a comment only before a space or `!`, so trimming the space of an empty `# ` would leave a syntax error. */
export function trimExpression(sql: string): string {
  let end = sql.length
  for (const token of tokenizeSQL(sql).reverse()) {
    if (!isBlankAtEnd(token)) break
    end = token.start
  }
  return sql.slice(0, end).trim()
}

function isBlankAtEnd(token: SQLToken): boolean {
  if (token.kind === 'whitespace') return true
  return token.kind === 'line_comment' && /^#\s*$/.test(token.text)
}

function literalFallsBackToNull(type: string, insideNullable: boolean): boolean {
  const { family, args } = parseTypeFamily(type)
  if (family === 'SIMPLEAGGREGATEFUNCTION') {
    const valueType = args.at(-1)
    return args.length >= 2 && valueType !== undefined && literalFallsBackToNull(valueType, insideNullable)
  }
  // ClickHouse rejects Nullable(Nullable(...)) and Nullable(LowCardinality(...)).
  if (family === 'NULLABLE') {
    const [inner] = args
    return !insideNullable && args.length === 1 && inner !== undefined && literalFallsBackToNull(inner, true)
  }
  return insideNullable && NULL_ON_UNPARSABLE_LITERAL_FAMILIES.has(family)
}

function unwrapColumnType(type: string): string {
  let base = type.trim()
  for (;;) {
    const { family, args } = parseTypeFamily(base)
    const [inner] = args
    if (args.length !== 1 || inner === undefined || (family !== 'NULLABLE' && family !== 'LOWCARDINALITY')) {
      return base
    }
    base = inner
  }
}

function parseTypeFamily(type: string): { family: string; args: string[] } {
  const trimmed = type.trim()
  const open = trimmed.indexOf('(')
  if (open === -1 || !trimmed.endsWith(')')) return { family: normalizeTypeFamily(trimmed), args: [] }
  return {
    family: normalizeTypeFamily(trimmed.slice(0, open)),
    args: splitTopLevelComma(trimmed.slice(open + 1, -1)),
  }
}

function normalizeTypeFamily(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toUpperCase()
}
