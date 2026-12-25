import { LITERAL_WORDS } from './expression-keywords.js'
import { type SQLToken, stringLiteralValue, UNICODE_CLOSING_QUOTE, WHITESPACE } from './sql-lexer.js'
import { UNPAIRED_SURROGATE } from './sql-literal.js'

// A small lexer for text-index SQL fragments, not a SQL grammar. Keep literals
// opaque to whitespace/parenthesis handling and canonicalize their byte escapes.
const ESCAPES: Record<string, number> = {
  '0': 0,
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  e: 27,
}
const UTF8 = new TextEncoder()

// Literal names and ambiguous keywords must remain identifiers when compared.
// Match ClickHouse's writeProbablyQuotedStringImpl (src/IO/WriteHelpers.cpp),
// including NULL, which its isValidIdentifier helper excludes separately.
export const QUOTED_IDENTIFIERS: ReadonlySet<string> = new Set([
  ...LITERAL_WORDS,
  'distinct',
  'all',
  'some',
  'table',
  'select',
  'from',
  'top',
  'values',
])

const SUPPORTED_LITERAL_BODY = /^(?:[^\\]|\\(?:x[\da-fA-F]{2}|[0abefnrtv\\'"`/=]))*$/

export function supportsQuotedBytes(token: SQLToken): boolean {
  // TextEncoder would turn an unpaired surrogate into the bytes of U+FFFD.
  if (!token.terminated || UNPAIRED_SURROGATE.test(token.text)) return false
  return /^[‘“$]/.test(token.text) || SUPPORTED_LITERAL_BODY.test(token.text.slice(1, -1))
}

/** Compare a complete SQL string by bytes only for verified escape spellings. */
export function sqlStringLiteralFingerprint(token: SQLToken): string | undefined {
  if (token.kind !== 'string' || !supportsQuotedBytes(token)) return undefined
  if (!token.text.startsWith("'")) {
    const raw = stringLiteralValue(token)
    return raw === undefined ? undefined : literalFromBytes(UTF8.encode(raw))
  }
  return stringLiteral(token.text.slice(1, -1))
}

/** A string literal's body as the canonical literal of the bytes ClickHouse reads from it. */
export function stringLiteral(body: string): string {
  const bytes = stringLiteralBytes(body)
  if (!bytes) throw new Error('Invalid hexadecimal SQL escape')
  return literalFromBytes(bytes)
}

/** Bytes of a single-quoted literal body, or undefined for a malformed hex escape. */
export function stringLiteralBytes(body: string): number[] | undefined {
  const bytes: number[] = []
  for (let i = 0; i < body.length; ) {
    const char = body[i] ?? ''
    if (char === "'" && body[i + 1] === "'") {
      bytes.push(39)
      i += 2
    } else if (char === '\\') {
      const next = String.fromCodePoint(body.codePointAt(i + 1) ?? 0)
      const hex = body.slice(i + 2, i + 4)
      if (next === 'x' && /^[\da-f]{2}$/i.test(hex)) {
        bytes.push(Number.parseInt(hex, 16))
        i += 4
      } else {
        // Unknown escapes (including regex \s and LIKE \%) keep their backslash.
        if (next === 'x') return undefined
        if (next === 'N') {
          i += 2
          continue
        }
        if (ESCAPES[next] === undefined && !["'", '"', '`', '\\', '/', '='].includes(next))
          bytes.push(92)
        bytes.push(...(ESCAPES[next] !== undefined ? [ESCAPES[next] ?? 0] : UTF8.encode(next)))
        i += 1 + next.length
      }
    } else {
      const point = String.fromCodePoint(body.codePointAt(i) ?? 0)
      bytes.push(...UTF8.encode(point))
      i += point.length
    }
  }
  return bytes
}

function literalFromBytes(bytes: Iterable<number>): string {
  return (
    "'" +
    Array.from(bytes)
      .map((byte) => {
        if (byte === 39) return "\\'"
        if (byte === 92) return '\\\\'
        if (byte >= 32 && byte < 127) return String.fromCharCode(byte)
        return `\\x${byte.toString(16).padStart(2, '0')}`
      })
      .join('') +
    "'"
  )
}

export function textSQLTokens(sql: string): string[] {
  const tokens: string[] = []
  const brackets: string[] = []
  for (let i = 0; i < sql.length; ) {
    const char = sql[i] ?? ''
    if (WHITESPACE.test(char)) {
      i++
      continue
    }
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i + 2)
      i = end < 0 ? sql.length : end + 1
      continue
    }
    if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2)
      if (end < 0) throw new Error('Unterminated SQL comment')
      i = end + 2
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      const start = i++
      let closed = false
      while (i < sql.length) {
        if (sql[i] === '\\') {
          i += 2
          continue
        }
        if (sql[i++] === char) {
          if (sql[i] === char) {
            i++
            continue
          }
          closed = true
          break
        }
      }
      if (!closed) throw new Error('Unterminated SQL quote')
      const raw = sql.slice(start, i)
      tokens.push(char === "'" ? stringLiteral(raw.slice(1, -1)) : raw)
      continue
    }
    const closingQuote = UNICODE_CLOSING_QUOTE[char]
    if (closingQuote !== undefined) {
      // ClickHouse reads ‘…’ and “…” as written and stores them as '...' and `...`.
      const end = sql.indexOf(closingQuote, i + 1)
      if (end < 0) throw new Error('Unterminated SQL quote')
      const body = sql.slice(i + 1, end)
      tokens.push(char === '‘' ? literalFromBytes(UTF8.encode(body)) : `\`${body.replace(/[\\`]/g, '\\$&')}\``)
      i = end + 1
      continue
    }
    if (char === '$') {
      // ClickHouse reads $tag$...$tag$ as a raw string and stores it as '...'.
      const tag = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i))?.[0]
      const end = tag === undefined ? -1 : sql.indexOf(tag, i + tag.length)
      if (tag !== undefined && end >= 0) {
        tokens.push(literalFromBytes(UTF8.encode(sql.slice(i + tag.length, end))))
        i = end + tag.length
        continue
      }
    }
    if (char === ';') throw new Error('Expected a SQL expression, not a statement')
    if ('([{'.includes(char)) brackets.push(char)
    if (')]}'.includes(char) && brackets.pop() !== { ')': '(', ']': '[', '}': '{' }[char]) {
      throw new Error('Unbalanced SQL brackets')
    }
    const word = sql
      .slice(i)
      .match(/^(?:\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|[\p{L}\p{N}_$]+|->|<=|>=|!=|<>|\|\||::|==)/u)?.[0]
    tokens.push(word ?? char)
    i += word?.length ?? 1
  }
  if (brackets.length) throw new Error('Unbalanced SQL brackets')
  return tokens
}

// Keywords that are operators after an operand (`a OR (b)`) but function names
// in operand position (`or(a, b)`), and keywords that are never function names.
const BINARY_KEYWORDS = new Set(['and', 'or', 'in', 'is', 'like', 'ilike', 'between', 'div', 'mod', 'regexp'])
const PREFIX_KEYWORDS = new Set(['not', 'case', 'when', 'then', 'else'])

function endsOperand(token: string | undefined): boolean {
  if (token === undefined) return false
  if ([')', ']', '}'].includes(token) || ["'", '"', '`'].includes(token[0] ?? '')) return true
  const word = token.toLowerCase()
  // NOT and GLOBAL end an operand for what follows: `x NOT IN (...)`, `x GLOBAL IN (...)`.
  return (
    /^[\p{L}\p{N}_$]/u.test(token) &&
    !BINARY_KEYWORDS.has(word) &&
    !(PREFIX_KEYWORDS.has(word) && word !== 'not')
  )
}

/** Whether `(` at tokens[i] calls the word before it rather than following a keyword. */
function isCall(tokens: string[], i: number): boolean {
  const word = tokens[i - 1] ?? ''
  if (!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(word)) return false
  const lower = word.toLowerCase()
  if (PREFIX_KEYWORDS.has(lower)) return false
  return !(BINARY_KEYWORDS.has(lower) && endsOperand(tokens[i - 2]))
}

export function formatTextSQL(tokens: string[]): string {
  let sql = ''
  for (const [i, token] of tokens.entries()) {
    const previous = tokens[i - 1]
    const tight =
      i === 0 ||
      [')', ']', '}', ',', '.'].includes(token) ||
      ['(', '[', '{', '.'].includes(previous ?? '') ||
      (token === '(' && isCall(tokens, i)) ||
      // `[` after an operand subscripts it, as ClickHouse writes `lower(s)[1]`;
      // after an operator or keyword it opens an array: `x IN [1]`, `NOT [1]`.
      (token === '[' && endsOperand(previous) && previous?.toLowerCase() !== 'not')
    sql += (tight ? '' : ' ') + token
  }
  return sql
}

export function normalizeTextIndexSQL(sql: string): string {
  return formatTextSQL(textSQLTokens(sql))
}

export function textExpressionFingerprint(sql: string): string {
  let tokens = textSQLTokens(sql)
  // ClickHouse may add or remove the outer INDEX expression parentheses.
  while (tokens[0] === '(' && tokens.at(-1) === ')') {
    let depth = 0
    const wraps = tokens.every((token, i) => {
      if (token === '(') depth++
      if (token === ')') depth--
      return depth !== 0 || i === tokens.length - 1
    })
    if (!wraps) break
    tokens = tokens.slice(1, -1)
  }
  return formatTextSQL(tokens)
}

// Compare redundant identifier quotes without removing them from generated SQL.
export function textSQLFingerprint(sql: string): string {
  return JSON.stringify(
    textSQLTokens(sql).map((token) => {
      const identifier = token.match(/^([`"])([A-Za-z_][A-Za-z0-9_]*)\1$/)?.[2]
      if (identifier === undefined) return token
      // Backticks and double quotes name the same identifier; preserve its case.
      return QUOTED_IDENTIFIERS.has(identifier.toLowerCase()) ? `\`${identifier}\`` : identifier
    }),
  )
}
