import { isTrivia, sqlTokens, tokenizeSQL, type SQLToken, WHITESPACE } from './sql-lexer.js'

interface SplitOptions {
  /** `//`, `# ` and `#!`; `--` comments are always stripped. */
  lineComments: boolean
}

const CLICKHOUSE: SplitOptions = { lineComments: true }
const BEFORE_562: SplitOptions = { lineComments: false }

export function splitSqlStatements(sql: string): string[] {
  return split(sql, CLICKHOUSE).map((piece) => piece.text)
}

export function extractExecutableStatements(sql: string): string[] {
  return extract(sql, CLICKHOUSE).statements.map((piece) => piece.text)
}

export interface ExecutableStatementWithComments {
  sql: string
  /** The `--` comments on lines of their own since the previous executable statement, in blocks that only whitespace separates. */
  commentBlocks: string[][]
}

export function extractExecutableStatementsWithComments(sql: string): ExecutableStatementWithComments[] {
  const { statements, comments, stripped } = extract(sql, CLICKHOUSE)
  const result: ExecutableStatementWithComments[] = statements.map((piece) => ({ sql: piece.text, commentBlocks: [] }))
  let index = 0
  let previousOffset: number | undefined
  for (const comment of comments) {
    while (index < statements.length && (statements[index]?.end ?? 0) <= comment.offset) {
      index += 1
      previousOffset = undefined
    }
    const target = result[index]
    if (target === undefined) break
    if (!comment.ownLine) continue
    const blocks = target.commentBlocks
    const last = blocks[blocks.length - 1]
    if (last !== undefined && previousOffset !== undefined && stripped.slice(previousOffset, comment.offset).trim() === '') {
      last.push(comment.text)
    } else blocks.push([comment.text])
    previousOffset = comment.offset
  }
  return result
}

/** Only for telling whether a migration that an older chkit applied in part resumes at the statements it recorded. */
export function extractLegacyExecutableStatements(sql: string): string[] {
  return extract(sql, BEFORE_562).statements.map((piece) => piece.text)
}

interface Piece {
  text: string
  end: number
}

interface LineComment {
  /** Its offset in the text with `--` comments stripped. */
  offset: number
  text: string
  ownLine: boolean
}

function split(sql: string, options: SplitOptions): Piece[] {
  const statements: Piece[] = []
  let current = ''
  const lexedEnd = lexedEndAt(sql)

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i] ?? ''

    const end = regionEnd(sql, i, lexedEnd, options)
    if (end !== undefined) {
      current += sql.slice(i, end)
      i = end - 1
      continue
    }

    if (ch === ';') {
      const trimmed = current.trim()
      if (trimmed.length > 0) statements.push({ text: `${trimmed};`, end: i })
      current = ''
      continue
    }

    current += ch
  }

  const tail = current.trim()
  if (tail.length > 0) statements.push({ text: `${tail};`, end: sql.length - (current.length - current.trimEnd().length) })
  return statements
}

function extract(
  sql: string,
  options: SplitOptions,
): { statements: Piece[]; comments: LineComment[]; stripped: string } {
  let stripped = ''
  const comments: LineComment[] = []
  const lexedEnd = lexedEndAt(sql)

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i] ?? ''
    const next = sql[i + 1] ?? ''

    if (ch === '-' && next === '-') {
      const newline = sql.indexOf('\n', i)
      const lineStart = sql.lastIndexOf('\n', i - 1) + 1
      comments.push({
        offset: stripped.length,
        text: sql.slice(i, newline === -1 ? sql.length : newline).trim(),
        ownLine: sql.slice(lineStart, i).trim() === '',
      })
      if (newline === -1) break
      i = newline - 1
      continue
    }

    const end = regionEnd(sql, i, lexedEnd, options)
    if (end !== undefined) {
      stripped += sql.slice(i, end)
      i = end - 1
      continue
    }

    stripped += ch
  }

  const statements = split(stripped, options)
  // ClickHouse rejects a statement made only of comments as "Empty query".
  const executable = statements.filter((piece) => hasExecutableContent(piece.text))
  if (executable.length === statements.length) return { statements, comments, stripped }
  // The legacy split cuts a `#` or `//` comment at its `;`. Keeping the comment-only piece makes ClickHouse reject the file instead of running the commented-out text.
  if (!options.lineComments && [...sqlTokens(stripped, false)].some(isLineCommentWithSemicolon)) return { statements, comments, stripped }
  return { statements: executable, comments, stripped }
}

function regionEnd(
  sql: string,
  i: number,
  lexedEnd: (i: number) => number | undefined,
  options: SplitOptions,
): number | undefined {
  const end = quotedEnd(sql, i, lexedEnd)
  if (end !== undefined || !options.lineComments) return end
  return lineCommentEnd(sql, i)
}

// ClickHouse reads `#` as a comment only before a space or `!`.
function lineCommentEnd(sql: string, i: number): number | undefined {
  const ch = sql[i]
  const next = sql[i + 1]
  if (!(ch === '/' && next === '/') && !(ch === '#' && (next === ' ' || next === '!'))) return undefined
  const newline = sql.indexOf('\n', i)
  return newline === -1 ? sql.length : newline
}

// The legacy split does not know `//` and `#` comments, so inside one it keeps its own reading and statements end where they did before.
// The input is lexed only as far as needed, and only when a token could end elsewhere than the scanner reads it.
function lexedEndAt(sql: string): (i: number) => number | undefined {
  const tokens = sqlTokens(sql, false)
  const ends = new Map<number, number>()
  let lexedTo = 0
  return (i) => {
    while (lexedTo <= i) {
      const next = tokens.next()
      if (next.done) break
      const token = next.value
      const first = token.text[0]
      if (
        token.kind === 'block_comment' ||
        (token.kind === 'string' && first === '$') ||
        (token.kind === 'quoted_identifier' && first === '`')
      ) {
        ends.set(token.start, token.end)
      }
      lexedTo = token.end
    }
    return ends.get(i)
  }
}

// An unclosed quote or block comment runs to the end of the input.
function quotedEnd(sql: string, i: number, lexedEnd: (i: number) => number | undefined): number | undefined {
  const ch = sql[i] ?? ''
  if (ch === '/' && sql[i + 1] === '*') {
    const close = sql.indexOf('*/', i + 2)
    if (close === -1) return sql.length
    // The lexer nests comments: it ends elsewhere only when a `/*` opens first.
    const nested = sql.slice(i + 2, close + 1).includes('/*')
    return nested ? (lexedEnd(i) ?? close + 2) : close + 2
  }
  if (ch === '`') {
    const close = sql.indexOf('`', i + 1)
    if (close === -1) return sql.length
    // The lexer reads backslash escapes and doubled backticks, so it can end later.
    const escaped = sql.slice(i + 1, close).includes('\\') || sql[close + 1] === '`'
    return escaped ? (lexedEnd(i) ?? close + 1) : close + 1
  }
  if (ch === "'" || ch === '"') return quoteEnd(sql, i, ch)
  if (ch === '$') {
    // Only a heredoc ClickHouse reads: not an unclosed `$tag$`, nor a `$` inside a name.
    HEREDOC_OPEN.lastIndex = i
    return HEREDOC_OPEN.test(sql) ? lexedEnd(i) : undefined
  }
  return undefined
}

const HEREDOC_OPEN = /\$[A-Za-z0-9_]*\$/y

// A doubled quote ends one quoted part and starts the next, which ends where the escaped quote would.
function quoteEnd(sql: string, i: number, quote: string): number {
  for (let j = i + 1; j < sql.length; j += 1) {
    const ch = sql[j]
    if (ch === '\\' && j + 1 < sql.length) {
      j += 1
      continue
    }
    if (ch === quote) return j + 1
  }
  return sql.length
}

// An unterminated comment counts as content, so ClickHouse reports it.
function hasExecutableContent(statement: string): boolean {
  // Only these starts can lead to nothing but comments and whitespace.
  if (!/^[-/#]/.test(statement) && !WHITESPACE.test(statement[0] ?? '')) return true
  // The splitter appended the `;`; a trailing line comment would swallow it.
  const body = statement.endsWith(';') ? statement.slice(0, -1) : statement
  return tokenizeSQL(body).some((token) => !isTrivia(token) || !token.terminated)
}

function isLineCommentWithSemicolon(token: SQLToken): boolean {
  return token.kind === 'line_comment' && token.text.includes(';')
}
