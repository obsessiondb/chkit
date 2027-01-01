import type { MigrationPlan } from './model-types.js'
import { viewReplacementScope } from './view-replacement.js'

// `ON CLUSTER` goes right after the object reference that follows these. SQL that matches no anchor stays unchanged.
const ON_CLUSTER_ANCHORS = [
  'CREATE TABLE',
  'CREATE VIEW',
  'CREATE MATERIALIZED VIEW',
  'CREATE DATABASE',
  'CREATE DICTIONARY',
  // Does not share the `CREATE DICTIONARY` prefix: without its own anchor, `ON CLUSTER` would silently be left out.
  'CREATE OR REPLACE DICTIONARY',
  'ALTER TABLE',
  'DROP TABLE',
  'DROP VIEW',
  'DROP DICTIONARY',
  'CREATE FUNCTION',
  'DROP DATABASE',
  'ATTACH TABLE',
  'DETACH TABLE',
  'TRUNCATE TABLE',
  'OPTIMIZE TABLE',
] as const

// `ON CLUSTER` goes at the very end: these take several object references (`a TO b`, `a AND b`).
const ON_CLUSTER_TRAILING_ANCHORS = [
  'RENAME TABLE',
  'RENAME DICTIONARY',
  'RENAME DATABASE',
  'EXCHANGE TABLES',
  'EXCHANGE DICTIONARIES',
] as const

/** Safe to interpolate: `assertValidClusterName` checks the name. Quoted so the `{cluster}` macro works. */
export function onClusterClause(cluster: string | undefined): string {
  return cluster ? ` ON CLUSTER '${cluster}'` : ''
}

const OBJECT_GUARD = /^IF\s+(?:NOT\s+)?EXISTS\s+/i

const IDENTIFIER_PART = /(?:`(?:[^`\\]|\\.|``)*`|[^\s;(.`]+)/.source
const OBJECT_REFERENCE = new RegExp(`^${IDENTIFIER_PART}(?:\\.${IDENTIFIER_PART})*`)

// Checked only where injection would place it, so a COMMENT or view body containing "on cluster" cannot suppress injection.
const ON_CLUSTER_AT_REF = /^\s+ON\s+CLUSTER\b/i
const ON_CLUSTER_AT_END = /\bON\s+CLUSTER\s+\S+\s*$/i

function injectOnClusterClause(sql: string, clause: string): string {
  for (const anchor of ON_CLUSTER_TRAILING_ANCHORS) {
    if (!sql.startsWith(`${anchor} `)) continue
    const body = sql.endsWith(';') ? sql.slice(0, -1) : sql
    if (ON_CLUSTER_AT_END.test(body)) return sql
    return sql.endsWith(';') ? `${body}${clause};` : `${body}${clause}`
  }
  for (const anchor of ON_CLUSTER_ANCHORS) {
    if (!sql.startsWith(`${anchor} `)) continue
    const rest = sql.slice(anchor.length + 1)
    const guard = rest.match(OBJECT_GUARD)?.[0] ?? ''
    const afterGuard = rest.slice(guard.length)
    const ref = afterGuard.match(OBJECT_REFERENCE)?.[0]
    if (!ref) return sql
    const afterRef = afterGuard.slice(ref.length)
    if (ON_CLUSTER_AT_REF.test(afterRef)) return sql
    return `${anchor} ${guard}${ref}${clause}${afterRef}`
  }
  return sql
}

export function applyOnClusterToPlan(
  plan: MigrationPlan,
  cluster: string | undefined,
): MigrationPlan {
  if (!cluster) return plan
  const replacement = plan.operations.find((op) => viewReplacementScope(op.sql))
  if (replacement) {
    throw new Error(`${replacement.key}: createMode "orReplace" cannot verify the target on every ON CLUSTER host. Use strict or ifNotExists.`)
  }
  const clause = onClusterClause(cluster)
  return {
    ...plan,
    operations: plan.operations.map((operation) => ({
      ...operation,
      sql: injectOnClusterClause(operation.sql, clause),
      ...(operation.beforeRetry === undefined
        ? {}
        : { beforeRetry: injectOnClusterClause(operation.beforeRetry, clause) }),
    })),
    renameSuggestions: plan.renameSuggestions.map((suggestion) => ({
      ...suggestion,
      confirmationSQL: injectOnClusterClause(suggestion.confirmationSQL, clause),
    })),
  }
}
