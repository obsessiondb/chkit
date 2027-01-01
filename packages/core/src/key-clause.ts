import { EXPRESSION_KEYWORDS, LITERAL_WORDS, SPECIAL_ARGUMENT_FUNCTIONS } from './expression-keywords.js'
import { identifierName, isTrivia, type SQLToken, sqlTokens, tokenizeSQL } from './sql-lexer.js'
import { findTopLevelSQLPattern, stripWrappingParens } from './sql-scan.js'
import { QUOTED_IDENTIFIERS, sqlStringLiteralFingerprint, stringLiteral, supportsQuotedBytes } from './text-index-sql.js'

/** Drops comments, each leaving one space: callers rejoin the parts on one line, where a kept `--` comment would swallow the rest. */
export function splitTopLevelComma(input: string): string[] {
  const out: string[] = []
  let current = ''
  let depth = 0

  for (const token of sqlTokens(input)) {
    if (token.kind === 'line_comment' || (token.kind === 'block_comment' && token.terminated)) {
      current += ' '
      continue
    }
    if (token.kind === 'punctuation') {
      if (token.text === '(' || token.text === '[') depth += 1
      else if (token.text === ')' || token.text === ']') depth = Math.max(0, depth - 1)
      else if (token.text === ',' && depth === 0) {
        const part = current.trim()
        if (part.length > 0) out.push(part)
        current = ''
        continue
      }
    }
    current += token.text
  }

  const tail = current.trim()
  if (tail.length > 0) out.push(tail)

  return out
}

/** An entry that exactly names a declared column is kept whole, since the name itself may contain a comma. */
export function normalizeKeyColumns(
  values: string[] | undefined,
  declaredColumns: ReadonlySet<string> = new Set()
): string[] {
  return (values ?? []).flatMap((value) =>
    declaredColumns.has(value.trim()) ? [value.trim()] : splitTopLevelComma(value.trim())
  )
}

const PLAIN_COLUMN_REFERENCE = /^[A-Za-z_][A-Za-z0-9_]*$/

export function isPlainColumnReference(token: string): boolean {
  return PLAIN_COLUMN_REFERENCE.test(token)
}

// Spaces between operator characters count: the lexer reads != and ! = as the same two characters.
function comparisonTokens(sql: string): SQLToken[] {
  const operator = (t: SQLToken) => t.kind === 'punctuation' && !'()[]{},'.includes(t.text)
  return tokenizeSQL(sql).filter((token, i, tokens) => {
    if (token.kind !== 'whitespace') return true
    const left = tokens[i - 1]
    const right = tokens[i + 1]
    if (!left || !right || (left.kind === 'string' && right.kind === 'string')) return false
    // A trailing dot can belong to a number, and a minus after an operator starts a new token.
    if (left.kind === 'number' && right.text === '.') return true
    if (operator(left) && operator(right)) return right.text !== '-'
    return left.kind !== 'punctuation' && right.kind !== 'punctuation'
  })
}

function quotedFingerprint(token: SQLToken): string | undefined {
  if (token.kind === 'string') return keyLiteral(token)
  return supportsQuotedBytes(token) ? nameFingerprint(token, false) : undefined
}

// ClickHouse can drop wrapping parentheses, but (a, b) is a tuple and () is not an absent key.
function unwrapPartitionKey(key: string): string {
  let sql = key
  for (let inner = stripWrappingParens(sql); inner !== sql; inner = stripWrappingParens(sql)) {
    if (!inner) return key
    if (findTopLevelSQLPattern(inner, /^,/)) break
    sql = inner
  }
  return sql
}

function isBarePartitionColumn(token: SQLToken): boolean {
  if (token.kind !== 'identifier' || !isPlainColumnReference(token.text)) return false
  const lower = token.text.toLowerCase()
  // DATE and TIMESTAMP start typed literals only before a string.
  return lower === 'date' || lower === 'timestamp' || (!QUOTED_IDENTIFIERS.has(lower) && !EXPRESSION_KEYWORDS.has(lower))
}

function partitionKeyTokens(key: string): SQLToken[] {
  const tokens = comparisonTokens(unwrapPartitionKey(key))
  // Older servers omit the tuple constructor.
  if (tokens[0]?.text !== 'tuple' || tokens[1]?.text !== '(' || tokens.at(-1)?.text !== ')') return tokens
  const column = (t?: SQLToken) => t && (t.kind === 'quoted_identifier' || isBarePartitionColumn(t))
  let start = 2
  for (let i = start; i < tokens.length; i++) {
    if (i !== tokens.length - 1 && tokens[i]?.text !== ',') continue
    const [a, b, c, d] = tokens.slice(start, i)
    const size = i - start
    start = i + 1
    if (size === 1 && column(a)) continue
    if (size === 3 && column(a) && b?.text === '%' && c?.kind === 'number' && /^[1-9]\d*$/.test(c.text)) continue
    if (size === 4 && a && isBarePartitionColumn(a) && a.text.toLowerCase() !== 'tuple' &&
      b?.text === '(' && column(c) && d?.text === ')') continue
    return tokens
  }
  return tokens.some(t => t.text === ',') ? tokens.slice(1) : tokens
}

function isPartitionOperand(tokens: SQLToken[], i: number): boolean {
  const prev = tokens[i - 1]
  const next = tokens[i + 1]
  if (prev && !'(,+-*/%=<>!'.includes(prev.text)) return false
  if (next && !'),+-*/%=<>!'.includes(next.text)) return false
  return true
}

function samePartitionColumn(tokens: SQLToken[], i: number, other: SQLToken): boolean {
  const token = tokens[i]
  const [bare, quoted] = token?.kind === 'identifier' ? [token, other] : [other, token]
  if (quoted?.kind !== 'quoted_identifier' || !isBarePartitionColumn(bare)) return false
  if (!isPartitionOperand(tokens, i)) return false
  // In dateDiff(day, ...), day is a unit while a quoted day can read a column.
  const caller = tokens[i - 1]?.text === '(' && tokens[i - 2]
  if (caller && SPECIAL_ARGUMENT_FUNCTIONS.has(identifierName(caller)?.toLowerCase() ?? '')) return false
  return quotedFingerprint(quoted) === nameFingerprint(bare, false)
}

// After a comma or a wildcard the word could name a table or alias.
function isComparisonValue(tokens: SQLToken[], i: number): boolean {
  const op = tokens[i - 1]?.text
  if (op !== '=' && op !== '<' && op !== '>') return false
  if (op === '>' && (tokens[i - 2]?.text === '-' || tokens[i - 2]?.text === '=')) return false
  const next = tokens[i + 1]
  return !next || next.kind === 'whitespace' || '),+-*/%=<>!'.includes(next.text)
}

function literalWord(text: string): string | undefined {
  const word = text.toLowerCase()
  if (LITERAL_WORDS.has(word)) return word === 'infinity' ? 'inf' : word
}

export function samePartitionBy(left = '', right = ''): boolean {
  return sameStoredSQL(left, right, 'partition')
}

export function sameStoredSQL(left: string, right: string, context: 'partition' | 'expression' | 'literal' = 'expression'): boolean {
  if (left === right) return true
  const tokens = context === 'partition' ? partitionKeyTokens : comparisonTokens
  const before = tokens(left)
  const after = tokens(right)
  if (before.length !== after.length) return false
  const brackets: string[] = []
  let hasLiteral = false
  for (const [i, token] of before.entries()) {
    const other = after[i]
    if (!other || !token.terminated || !other.terminated) return false
    if (token.kind !== other.kind) {
      if (context !== 'partition' || !samePartitionColumn(before, i, other)) return false
      continue
    }
    const { kind, text } = token
    if (kind === 'string' || (context === 'partition' && kind === 'quoted_identifier')) {
      // x'41' and b'01' are not ordinary strings.
      for (const adjacent of [before[i - 1], before[i + 1]]) {
        if (adjacent && adjacent.kind !== 'whitespace' && adjacent.kind !== 'punctuation') return false
      }
      const bytes = quotedFingerprint(token)
      if (bytes === undefined || bytes !== quotedFingerprint(other)) return false
      if (kind === 'string') hasLiteral = true
      continue
    }
    if (context !== 'literal' && kind === 'identifier' && text !== other.text) {
      const word = literalWord(text)
      if (word === undefined || word !== literalWord(other.text)) return false
      if (context === 'partition' ? !isPartitionOperand(before, i) : !isComparisonValue(before, i)) return false
      continue
    }
    if (text !== other.text || text === ';' || kind.endsWith('_comment')) return false
    // ClickHouse 26.3 can cast the source spelling itself, e.g. ( 1 )::String.
    if (text === ':' && before[i + 1]?.text === ':') return false
    if (text === '$' || text === '#' || (kind === 'identifier' && text.includes('$'))) return false
    if ('([{'.includes(text)) brackets.push(text)
    if (')]}'.includes(text) && brackets.pop() !== { ')': '(', ']': '[', '}': '{' }[text]) return false
  }
  return (context !== 'literal' || hasLiteral) && brackets.length === 0
}

/** For comparison only. Pass the clause as rendered (`renderKeyClauseColumns`): an unquoted `user-id` reads as `user - id`. */
export function keyClauseFingerprint(sql: string): string {
  return fingerprint(sql, 'public')
}

// The `public` mode must stay compatible with chkit-py's fingerprint.
export function storedKeyFingerprint(sql: string, mode: 'stored' | 'planned' | 'membership' = 'stored'): string {
  return fingerprint(sql, mode)
}

function keyLiteral(token: SQLToken): string | undefined {
  if (!token.text.startsWith("'") || !/\\[ \t-\r]/.test(token.text)) return sqlStringLiteralFingerprint(token)
  // ClickHouse keeps a backslash before a space but consumes one before an ASCII whitespace control.
  const text = token.text.replace(/\\([\\ \t-\r])/g, (pair, next: string) =>
    next === '\\' ? pair : next === ' ' ? '\\\\ ' : next)
  return sqlStringLiteralFingerprint({ ...token, text })
}

function fingerprint(sql: string, mode: 'public' | 'stored' | 'planned' | 'membership'): string {
  const compareStrings = mode !== 'public' && mode !== 'membership'
  const parts: string[] = []
  let canCastByValue = false
  for (const token of sqlTokens(sql)) {
    if (isTrivia(token)) continue
    // A cast of a number, tuple or array can depend on its source spelling.
    if (compareStrings && !canCastByValue && token.text === ':' && sql[token.end] === ':') return JSON.stringify(sql)
    if (mode !== 'public' && token.kind === 'string') {
      const joined = /[a-zA-Z0-9_$]/.test(sql[token.start - 1] ?? '')
      const literal = joined || !compareStrings ? undefined : keyLiteral(token)
      canCastByValue = literal !== undefined
      parts.push(literal ?? JSON.stringify([joined, token.text]))
    } else {
      const qualified = parts.at(-1) === '.'
      // Older servers can report a quoted column bare; only planning has both original spellings to tell it from a literal.
      if ((mode === 'planned' || mode === 'membership') && !qualified && token.kind === 'identifier') {
        const word = literalWord(token.text)
        if (word !== undefined) {
          parts.push(word)
          canCastByValue = false
          continue
        }
      }
      const name = nameFingerprint(token, qualified)
      canCastByValue = name !== undefined
      parts.push(name ?? token.text)
    }
  }
  return parts.join(' ')
}

// ClickHouse always quotes a column named `null`, so a bare NULL is the literal unless a dot qualifies it (`c.null`).
// It leaves columns named `true`, `false`, `inf` or `nan` bare, so those always compare as names.
function nameFingerprint(token: SQLToken, qualified: boolean): string | undefined {
  if (token.kind === 'identifier') {
    return token.text.toLowerCase() === 'null' && !qualified ? undefined : `\`${stringLiteral(token.text)}`
  }
  if (token.kind !== 'quoted_identifier' || !token.terminated) return undefined
  const quote = token.text[0] ?? ''
  const body = token.text.slice(1, -1)
  // ClickHouse reads a “…” name as written, without escapes.
  if (quote === '“') return `\`${stringLiteral(body.replace(/['\\]/g, '\\$&'))}`
  // A bare `'` is escaped so it is never read as half of a doubled `''`.
  let literal = ''
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i] ?? ''
    if (char === '\\') {
      literal += body.slice(i, i + 2)
      i += 1
    } else if (char === quote && body[i + 1] === quote) {
      literal += `\\${quote}`
      i += 1
    } else {
      literal += char === "'" ? "\\'" : char
    }
  }
  try {
    return `\`${stringLiteral(literal)}`
  } catch {
    return undefined
  }
}
