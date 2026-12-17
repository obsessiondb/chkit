import { createHash } from 'node:crypto'

import { identifierName, isTrivia, tokenizeSQL, type SQLToken } from './sql-lexer.js'

/**
 * The SQL of a statement, comments and whitespace aside: what ClickHouse
 * parses is the same for two statements with the same fingerprint. Any other
 * change (a name, a literal, a keyword's case, a token added or removed)
 * changes it. Trailing `;` do not count. The inline data of an
 * `INSERT … FORMAT <name>` statement is not SQL: everything after the format
 * name counts byte for byte.
 *
 * The journal records it per statement, so a resumed or retried migration can
 * tell that a statement it skips as completed is the one that ran (#599). The
 * `v1:` prefix names this encoding; chkit-py computes the same value.
 */
export function statementFingerprint(statement: string): string {
  const tokens = tokenizeSQL(statement).filter((token) => !isTrivia(token))
  const dataStart = inlineDataStart(tokens)
  const sql = (dataStart === undefined ? tokens : tokens.filter((token) => token.end <= dataStart)).map(
    (token) => token.text,
  )
  if (dataStart === undefined) {
    while (sql.at(-1) === ';') sql.pop()
  }
  const hash = createHash('sha256')
  // Each token is length-prefixed, so token boundaries are part of the hash; the
  // inline data starts with `#`, which no length prefix does.
  for (const text of sql) hash.update(`${Buffer.byteLength(text, 'utf8')}:${text}`, 'utf8')
  if (dataStart !== undefined) {
    const data = statement.slice(dataStart)
    hash.update(`#${Buffer.byteLength(data, 'utf8')}:${data}`, 'utf8')
  }
  return `v1:${hash.digest('hex')}`
}

/**
 * Where the inline data of `INSERT … FORMAT <name>` starts: right after the
 * format name. The clause is a `FORMAT` outside parentheses and after the table
 * name, followed by a name. `VALUES` starts the rows another way, and so does a
 * `SELECT` or `WITH`, unless it reads the inline data with `input()`. Undefined
 * for any other statement. A misreading only makes the fingerprint stricter.
 */
function inlineDataStart(tokens: readonly SQLToken[]): number | undefined {
  const wordAt = (index: number) => tokens[index]?.text.toUpperCase()
  if (wordAt(0) !== 'INSERT') return undefined
  // `INTO`, an optional `TABLE` and the table name, where any word is a name.
  let nameEnd = wordAt(1) === 'INTO' ? 2 : 0
  if (wordAt(nameEnd) === 'TABLE') nameEnd += 1
  while (tokens[nameEnd + 1]?.text === '.') nameEnd += 2
  let depth = 0
  let selects = false
  let readsInput = false
  for (const [index, token] of tokens.entries()) {
    if (token.text === '(') depth += 1
    else if (token.text === ')') depth -= 1
    if (index <= nameEnd) continue
    if (selects && identifierName(token) === 'input' && tokens[index + 1]?.text === '(') readsInput = true
    if (depth !== 0 || token.kind !== 'identifier') continue
    const word = wordAt(index)
    if (word === 'SELECT' || word === 'WITH') selects = true
    if (word === 'VALUES' && !selects) return undefined
    const name = tokens[index + 1]
    if (word === 'FORMAT' && (!selects || readsInput) && name?.kind === 'identifier') return name.end
  }
  return undefined
}
