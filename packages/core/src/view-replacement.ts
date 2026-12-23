import { quoteIdentifier } from './identifier.js'
import { STRICT_READ_SETTINGS } from './read-settings.js'
import { identifierName, isTrivia, sqlTokens, type SQLToken } from './sql-lexer.js'
import { stringLiteral } from './sql-literal.js'

export const VIEW_REPLACEMENT_WARNING =
  'CREATE OR REPLACE VIEW overwrites an existing ordinary view, even on first deployment. Avoid concurrent DDL between the target check and replacement.'

export function viewReplacementScope(sql: string): 'cluster' | 'local' | 'unsupported' | undefined {
  return replacementTarget(sql)?.scope
}

type ReplacementTarget =
  | { scope: 'local' | 'cluster'; database?: string; name: string }
  | { scope: 'unsupported'; reason: string }

// Inspect the SQL that will actually run. Plugin rewrites can change the target,
// and operation keys cannot distinguish dots in database and object names.
function replacementTarget(sql: string): ReplacementTarget | undefined {
  const tokens = sqlTokens(sql)
  function next(): SQLToken | undefined {
    for (let item = tokens.next(); !item.done; item = tokens.next()) {
      if (!isTrivia(item.value)) return item.value
    }
  }
  const word = () => next()?.text.toUpperCase()
  if (word() !== 'CREATE' || word() !== 'OR' || word() !== 'REPLACE') return
  let kind = word()
  const securityPrefix = kind === 'SQL' || kind === 'DEFINER'
  while (kind === 'SQL' || kind === 'DEFINER') {
    if (kind === 'SQL') {
      if (word() !== 'SECURITY') break
      next()
      kind = word()
    } else {
      // DEFINER [=] user[@host]
      if (next()?.text === '=') next()
      kind = word()
      if (kind === '@') {
        next()
        kind = word()
      }
    }
  }
  if (securityPrefix && kind !== 'VIEW' && kind !== 'MATERIALIZED') {
    return { scope: 'unsupported', reason: 'Cannot verify the view replacement after the security clause.' }
  }
  if (kind !== 'VIEW') return
  const first = next()
  let following = next()
  const qualified = following?.text === '.'
  const last = qualified ? next() : first
  if (qualified) following = next()
  const database = qualified && first ? identifierName(first) : undefined
  const name = last && identifierName(last)
  if (!name || (qualified && !database) || following?.text === '.') {
    return { scope: 'unsupported', reason: 'Cannot verify CREATE OR REPLACE VIEW target. Quote names containing dots with backticks.' }
  }
  if (following?.text.toUpperCase() === 'UUID') {
    next()
    following = next()
  }
  const cluster = following?.text.toUpperCase() === 'ON' && word() === 'CLUSTER'
  return { scope: cluster ? 'cluster' : 'local', database, name }
}

export async function assertViewReplacementSafe(
  db: { query<T>(sql: string): Promise<T[]> },
  sql: string,
  options?: { manual: boolean },
): Promise<void> {
  const replacement = replacementTarget(sql)
  if (!replacement) return
  if (replacement.scope === 'unsupported') throw new Error(replacement.reason)
  if (replacement.scope === 'cluster') {
    if (options?.manual) return
    throw new Error('Cannot verify CREATE OR REPLACE VIEW on every ON CLUSTER host. For a hand-written migration, verify the target on each host before removing the "-- operation:" marker to run without this check.')
  }

  const { database: dbName, name } = replacement
  const database = dbName ? stringLiteral(dbName) : 'currentDatabase()'
  const target = (dbName ? `${quoteIdentifier(dbName)}.` : '') + quoteIdentifier(name)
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
