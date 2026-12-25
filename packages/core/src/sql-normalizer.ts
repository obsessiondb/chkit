import { isDistributedEngine, normalizeDistributedEngine } from './engine.js'
import { isKafkaEngine, normalizeKafkaEngine } from './kafka.js'
import { isQuoteChar } from './sql-scan.js'
import { escapeWhitespace } from './sql-literal.js'
import { type SQLToken, tokenizeSQL } from './sql-lexer.js'
import { textExpressionFingerprint, textSQLFingerprint } from './text-index-sql.js'

const SYNTHETIC_EPHEMERAL_DEFAULT = /^defaultValueOfTypeName\s*\(\s*'(?:[^'\\]|\\.|'')*'\s*\)$/s

/**
 * Compare expression tokens while preserving quoted values and identifier case.
 * SQL the lexer cannot read (e.g. an unterminated quote) falls back to its
 * normalizeStoredSQL form, encoded as a JSON string so it never equals a token
 * list.
 */
export function sqlExpressionFingerprint(value: string): string {
  try {
    return textSQLFingerprint(textExpressionFingerprint(value))
  } catch {
    return JSON.stringify(normalizeStoredSQL(value))
  }
}

/**
 * Whether `expression` is the default ClickHouse stores for a bare EPHEMERAL
 * column. ClickHouse synthesizes defaultValueOfTypeName('<type as written>');
 * the literal keeps alias spellings (BIGINT, TEXT) that system.columns.type
 * canonicalizes, so any single string literal counts.
 */
export function isSyntheticEphemeralDefault(expression: string): boolean {
  return SYNTHETIC_EPHEMERAL_DEFAULT.test(expression.trim())
}

/**
 * Legacy one-line form for callers that expect whitespace inside quotes to collapse.
 * Comments are dropped and every run of whitespace becomes one space, inside
 * string literals too. When reading stored SQL, escape the whitespace in
 * quotes before it can collapse. Comments must go before the newlines do: a `--`, `//`,
 * `# ` or `#!` comment ends at its newline, so on a single line it would swallow
 * the rest of the fragment and the `;` the renderer appends after it (#232).
 * Comment syntax is ClickHouse's, from the shared lexer: markers inside string
 * literals, quoted identifiers and heredocs are text, and an unterminated block
 * comment or string is kept as written for ClickHouse to report.
 *
 * A dropped comment leaves one space, so the tokens around it never fuse: a
 * minus, an empty block comment and a minus become `- -`, not a `--` comment.
 * Text without comments or a stray `#` normalizes exactly as a plain
 * whitespace collapse would, and the result is stable: normalizing it again
 * changes nothing.
 */
export function normalizeSQLFragment(value: string, options: { escapeQuotedWhitespace: true }): string
export function normalizeSQLFragment(value: string): string
export function normalizeSQLFragment(value: string, options?: { escapeQuotedWhitespace: true }): string {
  return normalizeTokens(value, (text) => options?.escapeQuotedWhitespace && isQuoteChar(text[0])
    ? escapeWhitespace(text)
    : text.replace(/\s+/g, ' ')).trim()
}

/** Preserve token bytes. Only drift's text fallback needs the table reader's escaped spelling. */
export function normalizeStoredSQL(value: string, options: { escapeQuotedWhitespace: true }): string
export function normalizeStoredSQL(value: string): string
export function normalizeStoredSQL(value: string, options?: { escapeQuotedWhitespace: true }): string {
  return normalizeTokens(value, (text) => {
    // Only an unpaired backslash before raw whitespace can consume the new escape.
    if (!options?.escapeQuotedWhitespace || !isQuoteChar(text[0]) || /(?:^|[^\\])(?:\\\\)*\\[\s\p{Cc}]/u.test(text)) return text
    return escapeWhitespace(text)
  })
}

function normalizeTokens(value: string, render: (text: string) => string): string {
  let out = ''
  let separator = ''
  let afterBareHash = false
  for (const token of tokenizeSQL(value)) {
    if (separatesTokens(token)) {
      // `#` not followed by a space or `!` is a syntax error in ClickHouse.
      // A space after it would turn it into a `# ` comment that hides the rest
      // of the fragment, so keep the error visible with a newline instead.
      separator = afterBareHash ? '\n' : ' '
      continue
    }
    if (out !== '') out += separator
    out += render(token.text)
    separator = ''
    afterBareHash = token.kind === 'punctuation' && token.text === '#'
  }
  return out
}

/**
 * SQL text without its comments, trimmed. Unlike normalizeSQLFragment, all
 * other text stays as written, including whitespace inside string literals.
 * chkit renders a column default expression on one line of a CREATE or ALTER
 * statement, where a `--` comment would swallow the `,`, `COMMENT`, `CODEC` or
 * `;` after it (#234).
 *
 * A run of whitespace and comments that holds a comment becomes one space, so
 * the tokens around it never fuse, or a newline after a stray `#`, for the
 * reason normalizeSQLFragment gives. A stray `#` at the end is followed by a
 * newline too: the ` COMMENT` or ` CODEC` rendered after it would otherwise
 * turn it into a `# ` comment that hides them. An unterminated block comment
 * or string is kept as written for ClickHouse to report.
 */
export function stripSQLComments(value: string): string {
  let out = ''
  let gap = ''
  let gapHasComment = false
  let afterBareHash = false
  for (const token of tokenizeSQL(value)) {
    const comment = isClosedComment(token)
    if (comment || token.kind === 'whitespace') {
      gap += token.text
      gapHasComment = gapHasComment || comment
      continue
    }
    out += gapHasComment ? (afterBareHash ? '\n' : ' ') : gap
    out += token.text
    gap = ''
    gapHasComment = false
    afterBareHash = token.kind === 'punctuation' && token.text === '#'
  }
  return afterBareHash ? `${out.trim()}\n` : out.trim()
}

export function normalizeEngine(engine: string): string {
  if (isKafkaEngine(engine)) return normalizeKafkaEngine(engine)
  if (isDistributedEngine(engine)) return normalizeDistributedEngine(engine)
  let normalized = engine.trim().replace(/^Shared/, '')
  if (!normalized.includes('(')) {
    normalized += '()'
  }
  return normalized
}

// Whitespace and closed comments.
function separatesTokens(token: SQLToken): boolean {
  return token.kind === 'whitespace' || isClosedComment(token)
}

function isClosedComment(token: SQLToken): boolean {
  return (token.kind === 'line_comment' || token.kind === 'block_comment') && token.terminated
}
