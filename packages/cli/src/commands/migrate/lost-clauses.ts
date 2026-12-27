import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isUnknownDatabaseError, listViewDetails, type ClickHouseExecutor, type UnmanagedClause } from '@chkit/clickhouse'
import { extractExecutableStatements, identifierName, isTrivia, tokenizeSQL } from '@chkit/core'

import type { SchemaWarning } from './pending-sql.js'

type Site = Pick<SchemaWarning, 'migration' | 'statement' | 'operation'>

/** Warns about live clauses that are gone once the pending migrations recreate their object. */
export async function lostClauseWarnings(
  migrationsDir: string,
  pending: readonly string[],
  defaultDatabase: string | undefined,
  db: ClickHouseExecutor,
): Promise<SchemaWarning[]> {
  const files = await Promise.all(
    pending.map(async (migration) => ({ migration, sql: await readFile(join(migrationsDir, migration), 'utf8') })),
  )
  const recreated = findRecreatedObjects(files, defaultDatabase ?? 'default')
  if (recreated.size === 0) return []
  let clauses: UnmanagedClause[]
  try {
    clauses = await liveUnmanagedClauses(db, [...recreated.keys()])
  } catch (error) {
    if (isUnknownDatabaseError(error)) return []
    const reason = error instanceof Error ? error.message : String(error)
    return [...recreated].map(([object, site]) => ({
      ...site,
      message: `Could not check whether recreating ${object} drops clauses that the schema has no field for: ${reason}`,
    }))
  }
  return [...recreated].flatMap(([object, site]) => {
    const lostClauses = clauses.filter((clause) => clause.object === object)
    if (lostClauses.length === 0) return []
    return [{
      ...site,
      message: `Recreating ${object} drops clauses that the schema has no field for. Unless the migration already restores them, add statements after the CREATE that do.`,
      lostClauses,
    }]
  })
}

async function liveUnmanagedClauses(db: ClickHouseExecutor, objects: string[]): Promise<UnmanagedClause[]> {
  const databases = [...new Set(objects.map((name) => name.slice(0, name.indexOf('.'))))]
  const tables = await db.listTableDetails(databases, new Set(objects))
  const views = await listViewDetails(db, databases, new Set(objects))
  return [...tables, ...views].flatMap((item) => item.unmanagedClauses ?? [])
}

/**
 * The objects whose name the migrations take from the live object and give to
 * a new one, with the statement that takes it: DROP then CREATE, CREATE OR
 * REPLACE, or a RENAME or EXCHANGE with a table the migrations create.
 */
export function findRecreatedObjects(
  files: ReadonlyArray<{ migration: string; sql: string }>,
  defaultDatabase: string,
): Map<string, Site> {
  const removed = new Map<string, Site>()
  const created = new Set<string>()
  const recreated = new Map<string, Site>()
  const create = (name: string, replaces?: Site) => {
    const site = replaces ?? removed.get(name)
    if (site && !created.has(name)) recreated.set(name, site)
    created.add(name)
  }
  for (const { migration, sql } of files) {
    for (const [index, statement] of extractExecutableStatements(sql).entries()) {
      const tokens = tokenizeSQL(statement).filter((token) => !isTrivia(token))
      const words = tokens.slice(0, 8).map((token) => (token.kind === 'identifier' ? token.text.toUpperCase() : '?')).join(' ')
      const operation = DDL.exec(words)
      if (!operation) continue
      const [prefix, verb = '', kind = ''] = operation
      const site = { migration, statement: index + 1, operation: `${verb} ${kind}` }
      const names = readNames(tokens.slice(prefix.trim().split(' ').length), defaultDatabase)
      const [first, second] = names
      if (!first) continue
      if (verb === 'DROP') {
        if (!created.delete(first)) removed.set(first, site)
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
  return recreated
}

const DDL =
  /^(CREATE OR REPLACE|REPLACE|CREATE|DROP|RENAME|EXCHANGE) (TABLES?|VIEW|MATERIALIZED VIEW)(?: IF(?: NOT)? EXISTS)?(?= |$)/

/** The object names of `a`, `a AND b` or `a TO b, c TO d`, qualified. */
function readNames(tokens: ReturnType<typeof tokenizeSQL>, defaultDatabase: string): string[] {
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
