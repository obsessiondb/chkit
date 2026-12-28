import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { viewReplacementScope, VIEW_REPLACEMENT_WARNING, extractExecutableStatementsWithComments, isTrivia, splitTopLevelComma, tokenizeSQL, type SQLToken } from '@chkit/core'

import type { UnmanagedClause } from '@chkit/clickhouse'
import { statementOperation } from '../../runtime/safety-markers.js'

export interface SchemaWarning {
  migration: string
  statement: number
  operation: string
  message: string
  /** The live clauses that recreating the object drops. */
  lostClauses?: UnmanagedClause[]
}

const MESSAGE =
  'Manual SQL may cause schema drift. Check that the schema definitions and snapshot reflect the intended change.'

// Only return recognized keywords. Even a short SQL preview may contain credentials.
const DDL = /^(?:(?:CREATE(?: OR REPLACE)?|REPLACE|DROP|RENAME) (?:TABLE|(?:MATERIALIZED )?VIEW|DICTIONARY|INDEX)|(?:DROP|RENAME) DATABASE|EXCHANGE (?:TABLES|DICTIONARIES))(?= |$)/
const ALTER = /^ALTER TABLE (?:IF EXISTS )?\S+(?: \. \S+)? (?:ON CLUSTER \S+ )?/
const ACTION = /^(?:(?:ADD|DROP) (?:COLUMN|INDEX|PROJECTION|CONSTRAINT)|MODIFY (?:COLUMN|SETTING|ORDER BY|QUERY|COMMENT|REFRESH|SQL SECURITY|DEFINER)|(?:ALTER|RENAME|COMMENT) COLUMN|(?:MODIFY|REMOVE) (?:TTL|SAMPLE BY)|RESET SETTING)(?= |$)/

/** Inspect the files before plugins run. A plugin can remove all statements on purpose. */
export async function inspectPendingSql(migrationsDir: string, pending: readonly string[]) {
  const checks = await Promise.all(
    pending.map(async (migration) => {
      const sql = await readFile(join(migrationsDir, migration), 'utf8')
      const statements = extractExecutableStatementsWithComments(sql)
      const warnings: SchemaWarning[] = []
      for (const [index, statement] of statements.entries()) {
        const replacement = viewReplacementScope(statement.sql)
        const marked = statementOperation(statement)
        if (marked && !replacement) continue
        const operation = replacement ? 'CREATE OR REPLACE VIEW' : schemaOperation(statement.sql)
        if (!operation) continue
        let message = marked ? VIEW_REPLACEMENT_WARNING : MESSAGE
        if (replacement === 'unsupported') {
          message = 'Cannot verify this view replacement. Check the security clauses and quote dotted identifiers.'
        } else if (replacement === 'cluster' && !marked) {
          message = `${MESSAGE} Manual ON CLUSTER replacements bypass the target check and can overwrite tables. Verify the target on every host.`
        }
        warnings.push({ migration, statement: index + 1, operation, message })
      }
      return { migration, empty: statements.length === 0, warnings }
    }),
  )
  return {
    emptyMigrations: checks.filter((check) => check.empty).map((check) => check.migration),
    schemaWarnings: checks.flatMap((check) => check.warnings),
  }
}

function schemaOperation(sql: string): string | undefined {
  const tokens = tokenizeSQL(sql).filter((token) => !isTrivia(token))
  if (keyword(tokens[0]) !== 'ALTER') {
    return DDL.exec(tokens.slice(0, 5).map(keyword).join(' '))?.[0]
  }

  const code = tokens.map(keyword).join(' ')
  const alter = ALTER.exec(code)
  if (!alter) return undefined
  for (const action of splitTopLevelComma(code.slice(alter[0].length))) {
    // ClickHouse's formatter wraps each action in parentheses.
    const change = ACTION.exec(action.replace(/^\( /, ''))?.[0]
    if (change) return change
  }
  return undefined
}

function keyword(token: SQLToken | undefined): string {
  if (token?.kind === 'identifier') return token.text.toUpperCase()
  if (token?.kind === 'punctuation') return token.text
  return '?'
}
