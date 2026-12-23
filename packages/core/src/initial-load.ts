import { renderQualifiedName } from './identifier.js'
import { identifierName, isTrivia, tokenizeSQL } from './sql-lexer.js'

// A failed CREATE AS SELECT can leave a partial table on 26.3. IF NOT EXISTS
// would silently skip the load. Row policies can hide it from system.tables.
export async function assertInitialLoadTargetAbsent(
  statement: string,
  query: (sql: string) => Promise<Array<{ result: number }>>,
): Promise<void> {
  const tokens = tokenizeSQL(statement).filter((token) => !isTrivia(token))
  if (!tokens.some((token, i) => /^as$/i.test(token.text) && /^(select|with)$/i.test(tokens[i + 1]?.text ?? ''))) return
  const prefix = (words: string[]) => words.every((word, index) => tokens[index]?.text.toUpperCase() === word)
  let start = -1
  if (prefix(['CREATE', 'OR', 'REPLACE', 'TABLE'])) start = 4
  else if (prefix(['CREATE', 'TABLE', 'IF', 'NOT', 'EXISTS'])) start = 5
  else if (prefix(['CREATE', 'TABLE'])) start = 2
  const database = tokens[start]
  const table = tokens[start + 2]
  const dbName = database && identifierName(database)
  const name = table && identifierName(table)
  if (!dbName || !name || tokens[start + 1]?.text !== '.') {
    throw new Error('Cannot identify the destination of the initial SELECT. Inspect the table before retrying.')
  }
  const target = renderQualifiedName(dbName, name)
  const rows = await query(`EXISTS TABLE ${target}`)
  if (rows.length !== 1 || rows[0]?.result !== 0) {
    throw new Error(`Cannot confirm ${target} is absent for the initial SELECT. Inspect its rows and preserve the table under another name before applying the initial SELECT.`)
  }
}
