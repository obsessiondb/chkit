import { quoteIdentifier } from './identifier.js'
import { STRICT_READ_SETTINGS } from './read-settings.js'
import { identifierName, isTrivia, sqlTokens, type SQLToken } from './sql-lexer.js'
import { stringLiteral } from './sql-literal.js'

export const VIEW_REPLACEMENT_WARNING =
  'CREATE OR REPLACE VIEW overwrites an existing ordinary view, even on first deployment. Avoid concurrent DDL between the target check and replacement.'

export function viewReplacementScope(sql: string): 'cluster' | 'local' | undefined {
  const tokens = replacementTokens(sql)
  if (!tokens) return
  return hasClusterClause(tokens) ? 'cluster' : 'local'
}

function hasClusterClause(tokens: SQLToken[]): boolean {
  const afterName = tokens[5]?.text === '.' ? 7 : 5
  return tokens[afterName]?.text.toUpperCase() === 'ON' && tokens[afterName + 1]?.text.toUpperCase() === 'CLUSTER'
}

// Inspect the SQL that will actually run. Plugin rewrites can change the target,
// and operation keys cannot distinguish dots in database and object names.
function replacementTokens(sql: string): SQLToken[] | undefined {
  const prefix = ['CREATE', 'OR', 'REPLACE', 'VIEW']
  const tokens: SQLToken[] = []
  for (const token of sqlTokens(sql)) {
    if (isTrivia(token)) continue
    if (tokens.length < prefix.length && token.text.toUpperCase() !== prefix[tokens.length]) return
    tokens.push(token)
    if (tokens.length === 9) break
  }
  return tokens.length >= prefix.length ? tokens : undefined
}

export async function assertViewReplacementSafe(
  db: { query<T>(sql: string): Promise<T[]> },
  sql: string,
  options?: { manual: boolean },
): Promise<void> {
  const tokens = replacementTokens(sql)
  if (!tokens) return
  const qualified = tokens[5]?.text === '.'
  const first = tokens[4] && identifierName(tokens[4])
  const name = qualified ? tokens[6] && identifierName(tokens[6]) : first
  if (!first || !name) throw new Error('Cannot verify CREATE OR REPLACE VIEW target.')
  if (hasClusterClause(tokens)) {
    if (options?.manual) return
    throw new Error('Cannot verify CREATE OR REPLACE VIEW on every ON CLUSTER host. For a hand-written migration, verify the target on each host before removing the "-- operation:" marker to run without this check.')
  }

  const database = qualified ? stringLiteral(first) : 'currentDatabase()'
  const target = (qualified ? `${quoteIdentifier(first)}.` : '') + quoteIdentifier(name)
  // system.tables may silently hide an existing object from this user.
  const exists = await db.query<{ result: number }>(`EXISTS TABLE ${target}`)
  const rows = await db.query<{ engine: string }>(
    `SELECT engine FROM system.tables WHERE database = ${database} AND name = ${stringLiteral(name)} SETTINGS ${STRICT_READ_SETTINGS}`,
  )
  if (exists.length === 1) {
    if (exists[0]?.result === 0 && rows.length === 0) return
    if (exists[0]?.result === 1 && rows.length === 1 && rows[0]?.engine === 'View') return
  }
  throw new Error(`Refusing to replace ${target}. Expected an absent target or ordinary View, found ${rows[0]?.engine || 'unverified metadata'}.`)
}
