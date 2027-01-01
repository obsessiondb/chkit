import { isDistributedEngine, normalizeDistributedEngine } from './engine.js'
import { isKafkaEngine, normalizeKafkaEngine } from './kafka.js'
import { isQuoteChar } from './sql-scan.js'
import { escapeWhitespace } from './sql-literal.js'
import { type SQLToken, tokenizeSQL } from './sql-lexer.js'
import { textExpressionFingerprint, textSQLFingerprint } from './text-index-sql.js'

const SYNTHETIC_EPHEMERAL_DEFAULT = /^defaultValueOfTypeName\s*\(\s*'(?:[^'\\]|\\.|'')*'\s*\)$/s

/** SQL the lexer cannot read falls back to a JSON string, which never equals a token list. */
export function sqlExpressionFingerprint(value: string): string {
  try {
    return textSQLFingerprint(textExpressionFingerprint(value))
  } catch {
    return JSON.stringify(normalizeStoredSQL(value))
  }
}

/** ClickHouse stores defaultValueOfTypeName('<type as written>') for a bare EPHEMERAL column. The literal keeps alias spellings that system.columns.type canonicalizes, so any one counts. */
export function isSyntheticEphemeralDefault(expression: string): boolean {
  return SYNTHETIC_EPHEMERAL_DEFAULT.test(expression.trim())
}

/**
 * Collapses whitespace inside string literals too. Comments go first: on a single line, a `--` comment would swallow the rest.
 * A dropped comment leaves one space, so the tokens around it never fuse into a `--`.
 */
export function normalizeSQLFragment(value: string, options: { escapeQuotedWhitespace: true }): string
export function normalizeSQLFragment(value: string): string
export function normalizeSQLFragment(value: string, options?: { escapeQuotedWhitespace: true }): string {
  return normalizeTokens(value, (text) => options?.escapeQuotedWhitespace && isQuoteChar(text[0])
    ? escapeWhitespace(text)
    : text.replace(/\s+/g, ' ')).trim()
}

/** Only drift's text fallback needs `escapeQuotedWhitespace`. */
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
      // A space after a stray `#` would turn it into a `# ` comment that hides the rest, so a newline keeps the error visible.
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

/** Keeps whitespace inside string literals, unlike normalizeSQLFragment. A stray `#` at the end gets a newline, or it would hide the COMMENT or CODEC rendered after it. */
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

function separatesTokens(token: SQLToken): boolean {
  return token.kind === 'whitespace' || isClosedComment(token)
}

function isClosedComment(token: SQLToken): boolean {
  return (token.kind === 'line_comment' || token.kind === 'block_comment') && token.terminated
}
