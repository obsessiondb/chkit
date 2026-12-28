import { plainReads } from './column-reads.js'
import { engineName, isMergeTreeEngine } from './engine.js'
import { normalizeKeyColumns, splitTopLevelComma } from './key-clause.js'
import type { ColumnDefinition, TableDefinition } from './model-types.js'
import { isTrivia, tokenizeSQL } from './sql-lexer.js'
import { normalizeStoredSQL } from './sql-normalizer.js'
import { stripWrappingParens } from './sql-scan.js'

const TABLE_RULE = /^(?:DELETE|WHERE|GROUP|RECOMPRESS|TO|SET)$/i

/** Why ClickHouse is certain to reject the column's TTL. Everything else is left to the server. */
export function columnTTLProblem(def: TableDefinition, column: ColumnDefinition, columns: ReadonlySet<string>): string | undefined {
  if (column.ttl === undefined) return undefined
  const mergeTree = isMergeTreeEngine(def.engine)
  if (!mergeTree && engineName(def.engine) !== 'EmbeddedRocksDB') return 'requires a MergeTree-family or EmbeddedRocksDB engine'
  const tokens = codeTokens(column.ttl)
  if (tokens.length === 0) return 'requires a nonempty expression'
  let depth = 0
  for (const { kind, text } of tokens) {
    if (text === '(' || text === '[') depth++
    if (text === ')' || text === ']') depth--
    const rule = kind === 'identifier' && TABLE_RULE.test(text) && !columns.has(text)
    if (depth < 0 || (depth === 0 && (text === ',' || text === ';' || rule))) {
      return 'must be one expiry expression. Rules such as DELETE, WHERE or TO DISK belong in the ttl of the table'
    }
  }
  if (column.defaultKind === 'EPHEMERAL' && column.default === undefined && !column.comment) {
    return 'is not supported on an EPHEMERAL column, which ClickHouse does not store'
  }
  if (!mergeTree) return undefined
  const partition = splitTopLevelComma(stripWrappingParens(normalizeStoredSQL(def.partitionBy ?? '')))
  for (const [field, keys] of [['orderBy', normalizeKeyColumns(def.orderBy, columns)], ['partitionBy', partition]] as const) {
    if (keys.some((key) => columns.has(key) ? key === column.name : plainReads(codeTokens(key), columns)?.includes(column.name))) {
      return `is not supported on a key column, and ${field} reads it`
    }
  }
  return undefined
}

function codeTokens(sql: string) {
  return tokenizeSQL(sql).filter((token) => !isTrivia(token))
}
