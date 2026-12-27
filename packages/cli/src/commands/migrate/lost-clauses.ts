import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isUnknownDatabaseError, listViewDetails, type ClickHouseExecutor, type UnmanagedClause } from '@chkit/clickhouse'
import { extractExecutableStatements, identifierName, isTrivia, tokenizeSQL } from '@chkit/core'

import type { SchemaWarning } from './pending-sql.js'

type Site = Pick<SchemaWarning, 'migration' | 'statement' | 'operation'>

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
): Promise<SchemaWarning[]> {
  const files = await Promise.all(
    pending.map(async (migration) => ({ migration, sql: await readFile(join(migrationsDir, migration), 'utf8') })),
  )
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
 */
export function findReplacements(
  files: ReadonlyArray<{ migration: string; sql: string }>,
  defaultDatabase: string,
): Replacement[] {
  const removed = new Map<string, Site>()
  const created = new Set<string>()
  const recreated = new Map<string, Site>()
  const parts = replacedParts()
  const create = (name: string, replaces?: Site) => {
    const site = replaces ?? removed.get(name)
    if (site && !created.has(name)) recreated.set(name, site)
    created.add(name)
  }
  for (const { migration, sql } of files) {
    for (const [index, statement] of extractExecutableStatements(sql).entries()) {
      const tokens = tokenizeSQL(statement).filter((token) => !isTrivia(token))
      const operation = DDL.exec(wordsOf(tokens.slice(0, 8)))
      if (!operation) continue
      const [prefix, verb = '', kind = ''] = operation
      const site = { migration, statement: index + 1, operation: `${verb} ${kind}` }
      const names = readNames(tokens.slice(prefix.trim().split(' ').length), defaultDatabase)
      const [first, second] = names
      if (!first) continue
      if (verb === 'ALTER') {
        if (!created.has(first)) parts.alter(first, tokens, { migration, statement: index + 1 })
      } else if (verb === 'DROP') {
        for (const name of names) if (!created.delete(name)) removed.set(name, site)
      } else if (verb === 'EXCHANGE' && second) {
        if (created.has(second)) create(first, site)
        if (created.has(first)) create(second, site)
      } else if (verb === 'RENAME') {
        for (let i = 0; i + 1 < names.length; i += 2) {
          const [from, to] = [names[i], names[i + 1]]
          if (!from || !to) continue
          if (created.delete(from)) create(to)
          else removed.set(from, site)
        }
      } else create(first, verb === 'CREATE' ? undefined : site)
    }
  }
  return [
    ...[...recreated].map(([object, site]) => ({ object, site })),
    ...parts.list().filter(({ object }) => !recreated.has(object)),
  ]
}

type Tokens = ReturnType<typeof tokenizeSQL>

/** Follows each column and projection through the ALTER statements of the migrations. */
function replacedParts() {
  const parts = new Map<string, Replacement>()
  /** The live part a name holds now, when that is not the one it started with; `''` for an added one. */
  const holds = new Map<string, string>()
  const vacated = new Map<string, { live: string; dropped: boolean; site: Site }>()

  const alter = (object: string, tokens: Tokens, site: Omit<Site, 'operation'>): void => {
    let depth = 0
    for (const [i, { text }] of tokens.entries()) {
      if (text === '(') depth += 1
      else if (text === ')') depth -= 1
      // ClickHouse's formatter wraps each action in parentheses.
      const starts = depth === 0 || (depth === 1 && tokens[i - 1]?.text === '(')
      const command = starts ? ALTER_COMMAND.exec(wordsOf(tokens.slice(i, i + 5))) : null
      if (!command) continue
      const [prefix, verb = '', kind = ''] = command
      const operation = `${verb} ${kind}`
      if (operation === 'MODIFY QUERY') {
        parts.set(`${object} QUERY`, { object, part: 'query', site: { ...site, operation } })
        return
      }
      const { name, end } = readPartName(tokens, i + prefix.split(' ').length)
      if (!name) continue
      const keyOf = (part: string) => `${object} ${kind} ${part}`
      const held = holds.get(keyOf(name)) ?? name
      const fill = (to: string, live: string) => {
        const key = keyOf(to)
        holds.set(key, live)
        const before = vacated.get(key)
        // A live part that only moved to another name lost nothing, unless a new one took its place.
        if (!before || live === before.live || !(before.dropped || live === '')) return
        parts.set(key, { object, part: kind === 'COLUMN' ? { column: before.live } : { projection: before.live }, site: before.site })
      }
      if (verb === 'ADD') fill(name, '')
      else if (verb === 'DROP' || operation === 'RENAME COLUMN') {
        const key = keyOf(name)
        const dropped = verb === 'DROP'
        parts.delete(key)
        if (dropped ? held !== '' || !vacated.has(key) : held === name) {
          vacated.set(key, { live: held || name, dropped, site: { ...site, operation } })
        }
        const to = dropped ? undefined : readPartName(tokens, end + 1).name
        if (to) fill(to, held)
      }
    }
  }
  return { alter, list: () => [...parts.values()] }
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
const ALTER_COMMAND = /^(DROP|ADD|MODIFY|RENAME) (PROJECTION|COLUMN|QUERY)(?: IF(?: NOT)? EXISTS)?(?= |$)/

/** The bare words in upper case, with `?` for every other token. */
function wordsOf(tokens: Tokens): string {
  return tokens.map((token) => (token.kind === 'identifier' ? token.text.toUpperCase() : '?')).join(' ')
}

/** The object names of `a`, `a AND b` or `a TO b, c TO d`, qualified. */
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
