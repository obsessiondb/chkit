import { type SQLToken, sqlTokens } from './sql-lexer.js'

type QuoteChar = "'" | '"' | '`'

export function isQuoteChar(char: string | undefined): char is QuoteChar {
  return char === "'" || char === '"' || char === '`'
}

// Unterminated input runs to the end of the string.
export function findQuoteEnd(sql: string, start: number, quote: string): number {
  for (let i = start + 1; i < sql.length; i += 1) {
    if (sql[i] === '\\') i += 1
    else if (sql[i] === quote) {
      if (sql[i + 1] === quote) i += 1
      else return i
    }
  }
  return sql.length
}

/** `(a), (b)` is left intact. */
export function stripWrappingParens(input: string): string {
  if (!input.startsWith('(') || !input.endsWith(')')) return input
  const close = findMatchingParen(input, 0)
  return close === input.length - 1 ? input.slice(1, -1).trim() : input
}

export function stripAllWrappingParens(input: string): string {
  let current = input
  while (true) {
    const inner = stripWrappingParens(current)
    if (inner === current) return current
    current = inner
  }
}

export function findMatchingParen(input: string, openIndex: number): number | undefined {
  let depth = 0
  for (const token of sqlTokens(input.slice(openIndex))) {
    if (token.kind !== 'punctuation') continue
    if (token.text === '(') depth += 1
    else if (token.text === ')') {
      depth -= 1
      if (depth === 0) return openIndex + token.start
    }
  }
  return undefined
}

/** The pattern is tried only where it does not start inside a word, and may run on past the token it starts in. */
export function findTopLevelSQLPattern(
  sql: string,
  pattern: RegExp,
): { index: number; length: number } | undefined {
  let depth = 0
  for (const token of sqlTokens(sql)) {
    if (token.kind === 'punctuation' && token.text === '(') {
      depth += 1
      continue
    }
    if (token.kind === 'punctuation' && token.text === ')') {
      depth -= 1
      continue
    }
    if (depth !== 0 || isTextToken(token)) continue
    for (let i = token.start; i < token.end; i += 1) {
      if (/[A-Za-z_]/.test(sql[i] ?? '') && i > 0 && /[A-Za-z0-9_]/.test(sql[i - 1] ?? '')) continue
      const match = sql.slice(i).match(pattern)
      if (match?.index === 0) return { index: i, length: match[0].length }
    }
  }
  return undefined
}

function isTextToken(token: SQLToken): boolean {
  return (
    token.kind === 'string' ||
    token.kind === 'quoted_identifier' ||
    token.kind === 'line_comment' ||
    token.kind === 'block_comment'
  )
}
