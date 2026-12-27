import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isUnknownDatabaseError, listViewDetails, type ClickHouseExecutor, type UnmanagedClause } from '@chkit/clickhouse'
import { extractExecutableStatements, identifierName, isTrivia, splitTopLevelComma, tokenizeSQL } from '@chkit/core'

import type { JournalStore } from '../../runtime/journal-store.js'
import { LiveNames } from './live-names.js'
import type { SchemaWarning } from './pending-sql.js'

type Site = Pick<SchemaWarning, 'migration' | 'statement' | 'operation'>

interface MigrationFile {
  migration: string
  sql: string
  /** The indexes of the statements that an earlier run completed. */
  completed?: ReadonlySet<number>
}

/** A live object, or the part of it, that the migrations replace with a new one. */
interface Replacement {
  object: string
  part?: { projection: string } | { column: string } | 'query'
  site: Site
}

/** Warns about live clauses that are gone once the pending migrations replace what they belong to. */
export async function lostClauseWarnings(
  migrationsDir: string,
  pending: readonly string[],
  defaultDatabase: string | undefined,
  db: ClickHouseExecutor,
  journalStore: Pick<JournalStore, 'readMigrationState'>,
): Promise<SchemaWarning[]> {
  const files: MigrationFile[] = await Promise.all(
    pending.map(async (migration) => ({ migration, sql: await readFile(join(migrationsDir, migration), 'utf8') })),
  )
  if (findReplacements(files, defaultDatabase ?? 'default').length === 0) return []
  // A resumed migration skips what it completed, so the live names are already the ones after that.
  for (const file of files) {
    const state = await journalStore.readMigrationState(file.migration)
    file.completed = new Set(state?.operations.filter((op) => op.status === 'completed').map((op) => op.operationIndex))
  }
  const replacements = findReplacements(files, defaultDatabase ?? 'default')
  if (replacements.length === 0) return []
  let losses: Array<{ replacement: Replacement; lostClauses: UnmanagedClause[] }>
  try {
    const clauses = await liveUnmanagedClauses(db, [...new Set(replacements.map(({ object }) => object))])
    losses = replacements
      .map((replacement) => ({ replacement, lostClauses: clauses.filter((clause) => isLost(clause, replacement)) }))
      .filter(({ lostClauses }) => lostClauses.length > 0)
    if (losses.some(({ replacement }) => replacement.part === 'query') && (await modifyQueryKeepsComments(db))) {
      losses = losses.filter(({ replacement }) => replacement.part !== 'query')
    }
  } catch (error) {
    if (isUnknownDatabaseError(error)) return []
    const reason = error instanceof Error ? error.message : String(error)
    return replacements.map((replacement) => ({
      ...replacement.site,
      message: `Could not check whether ${describe(replacement)} drops clauses that the schema has no field for: ${reason}`,
    }))
  }
  return losses.map(({ replacement, lostClauses }) => {
    const action = describe(replacement)
    return {
      ...replacement.site,
      message: `${action[0]?.toUpperCase()}${action.slice(1)} drops clauses that the schema has no field for. Edit the migration to restore them, unless it already does.`,
      lostClauses,
    }
  })
}

/** Since ClickHouse 26.10, a view column that keeps its name keeps its comment. */
async function modifyQueryKeepsComments(db: ClickHouseExecutor): Promise<boolean> {
  const [server] = await db.query<{ version: string }>('SELECT version() AS version')
  const [major = 0, minor = 0] = (server?.version ?? '').split('.').map(Number)
  return major * 100 + minor >= 2610
}

function isLost(clause: UnmanagedClause, { object, part }: Replacement): boolean {
  if (clause.object !== object) return false
  if (part === undefined) return true
  // MODIFY QUERY rebuilds the view's column list.
  if (part === 'query') return clause.column !== undefined
  if ('projection' in part) return clause.projection === part.projection
  // `DROP COLUMN n` also drops the subcolumns of a Nested `n`.
  return clause.column === part.column || clause.column?.startsWith(`${part.column}.`) === true
}

function describe({ object, part }: Replacement): string {
  if (part === undefined) return `recreating ${object}`
  if (part === 'query') return `changing the query of ${object}`
  return 'column' in part ? `recreating column ${part.column} of ${object}` : `recreating projection ${part.projection} of ${object}`
}

async function liveUnmanagedClauses(db: ClickHouseExecutor, objects: string[]): Promise<UnmanagedClause[]> {
  const databases = [...new Set(objects.map((name) => name.slice(0, name.indexOf('.'))))]
  const tables = await db.listTableDetails(databases, new Set(objects))
  const views = await listViewDetails(db, databases, new Set(objects))
  return [...tables, ...views].flatMap((item) => item.unmanagedClauses ?? [])
}

/**
 * What the migrations replace, with the statement that removes the live one.
 * An object: DROP then CREATE, CREATE OR REPLACE, or a RENAME or EXCHANGE with
 * a table the migrations create. A part of an object that stays: DROP then ADD
 * of a projection or column, the same through RENAME COLUMN, or MODIFY QUERY.
 * All names are the live ones, from before the migrations.
 */
export function findReplacements(
  files: readonly MigrationFile[],
  defaultDatabase: string,
): Replacement[] {
  const objects = new LiveNames<Site>()
  const parts = new Map<string, ObjectParts>()
  for (const { migration, sql, completed } of files) {
    for (const [index, statement] of extractExecutableStatements(sql).entries()) {
      const tokens = codeTokens(statement)
      const ddl = DDL.exec(tokens.slice(0, 8).map(wordOf).join(' '))
      if (!ddl) continue
      const [prefix, verb = '', kind = ''] = ddl
      const site = { migration, statement: index + 1, operation: `${verb} ${kind}` }
      const names = readNames(tokens.slice(prefix.split(' ').length), defaultDatabase)
      const [first] = names
      if (!first) continue
      if (completed?.has(index)) {
        // Live now, but still new to the table that a resumed cutover swaps it with.
        if (verb.startsWith('CREATE')) objects.add(first, true)
      } else if (verb === 'ALTER') {
        const { live } = objects.held(first)
        const altered = parts.get(live) ?? { COLUMN: new LiveNames<Site>(), PROJECTION: new LiveNames<Site>() }
        if (live) parts.set(live, altered)
        readAlter(altered, statement, site)
      } else if (verb === 'DROP') {
        for (const name of names) objects.drop(name, site)
      } else if (verb === 'RENAME' || verb === 'EXCHANGE') {
        for (let i = 0; i + 1 < names.length; i += 2) {
          const [from, to] = [names[i], names[i + 1]]
          if (!from || !to) continue
          if (verb === 'EXCHANGE') objects.rename(to, SWAP, site)
          objects.rename(from, to, site)
          if (verb === 'EXCHANGE') objects.rename(SWAP, from, site)
        }
      } else {
        if (verb !== 'CREATE') objects.drop(first, site)
        objects.add(first, prefix.endsWith('IF NOT EXISTS'))
      }
    }
  }
  const recreated = objects.replaced()
  return [
    ...[...recreated].map(([object, site]) => ({ object, site })),
    ...[...parts].filter(([object]) => !recreated.has(object)).flatMap(([object, { COLUMN, PROJECTION, query }]): Replacement[] => [
      ...[...PROJECTION.replaced()].map(([projection, site]) => ({ object, part: { projection }, site })),
      ...[...COLUMN.replaced()].map(([column, site]) => ({ object, part: { column }, site })),
      ...(query ? [{ object, part: 'query' as const, site: query }] : []),
    ]),
  ]
}

interface ObjectParts {
  COLUMN: LiveNames<Site>
  PROJECTION: LiveNames<Site>
  /** The last MODIFY QUERY. */
  query?: Site
}

type Tokens = ReturnType<typeof tokenizeSQL>

function readAlter(parts: ObjectParts, sql: string, statement: Site): void {
  for (const action of splitTopLevelComma(sql)) {
    const tokens = codeTokens(action)
    // `ALTER TABLE t` comes before the first action, and ClickHouse's formatter puts each action in parentheses.
    const words = tokens.map(wordOf)
    const start = words.findIndex((word, i) => ACTION.test(`${word} ${words[i + 1]}`))
    if (start === -1) continue
    const [verb, kind] = words.slice(start, start + 2)
    const site = { ...statement, operation: `${verb} ${kind}` }
    if (kind === 'QUERY') {
      parts.query = site
      return
    }
    const guard = /^IF (NOT )?EXISTS/.exec(words.slice(start + 2, start + 5).join(' '))
    const { name, end } = readPartName(tokens, start + 2 + (guard ? guard[0].split(' ').length : 0))
    if (!name) continue
    const names = kind === 'COLUMN' ? parts.COLUMN : parts.PROJECTION
    if (verb === 'ADD') names.add(name, guard !== null)
    else if (verb === 'DROP') names.drop(name, site)
    else names.rename(name, readPartName(tokens, end + 1).name, site)
  }
}

/** A column or projection name, such as `a` or the nested `n.a`, and the index after it. */
function readPartName(tokens: Tokens, start: number): { name: string; end: number } {
  const names: string[] = []
  let end = start
  for (; ; end += 2) {
    const token = tokens[end]
    const name = token && identifierName(token)
    if (!name) return { name: '', end }
    names.push(name)
    if (tokens[end + 1]?.text !== '.') return { name: names.join('.'), end: end + 1 }
  }
}

const DDL =
  /^(CREATE OR REPLACE|REPLACE|CREATE|DROP|RENAME|EXCHANGE|ALTER) (TABLES?|VIEW|MATERIALIZED VIEW)(?: IF(?: NOT)? EXISTS)?(?= |$)/
const ACTION = /^((ADD|DROP) (COLUMN|PROJECTION)|RENAME COLUMN|MODIFY QUERY)$/
/** Holds one side of an EXCHANGE. No object has this name. */
const SWAP = ''

function codeTokens(sql: string): Tokens {
  return tokenizeSQL(sql).filter((token) => !isTrivia(token))
}

/** A bare word in upper case, or `?` for any other token. */
function wordOf(token: Tokens[number]): string {
  return token.kind === 'identifier' ? token.text.toUpperCase() : '?'
}

/** The object names of `a, b`, `a AND b, c AND d` or `a TO b, c TO d`, qualified. */
function readNames(tokens: Tokens, defaultDatabase: string): string[] {
  const names: string[] = []
  for (let i = 0; i < tokens.length; i += 2) {
    const [token, separator, following] = tokens.slice(i, i + 3)
    const name = token && identifierName(token)
    if (!name) break
    const last = separator?.text === '.' && following ? identifierName(following) : undefined
    if (last) i += 2
    names.push(last ? `${name}.${last}` : `${defaultDatabase}.${name}`)
    if (!/^(AND|TO|,)$/i.test(tokens[i + 1]?.text ?? '')) break
  }
  return names
}
