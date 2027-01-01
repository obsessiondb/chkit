import { renderIdentifier } from './identifier.js'
import { unescapeQuoted } from './sql-lexer.js'
import { findQuoteEnd } from './sql-scan.js'
import { splitTopLevelComma } from './key-clause.js'
import type { TableDefinition } from './model-types.js'

/**
 * Without a column list ClickHouse drops EPHEMERAL keys as unknown fields.
 * With the default `flatten_nested = 1` it also rejects the name of a Nested column, so the `name.field` subcolumns are listed.
 */
export function insertColumnList(table: TableDefinition): string[] | undefined {
  if (!table.columns.some((column) => column.defaultKind === 'EPHEMERAL')) return undefined
  return insertableColumnNames(table).map(renderIdentifier)
}

export function insertableColumnNames(table: TableDefinition): string[] {
  return table.columns
    .filter((column) => column.defaultKind !== 'MATERIALIZED' && column.defaultKind !== 'ALIAS')
    .flatMap((column) => {
      const fields = nestedFieldNames(column.type)
      return fields ? fields.map((field) => `${column.name}.${field}`) : [column.name]
    })
}

function nestedFieldNames(type: string): string[] | undefined {
  const fields = /^Nested\s*\((.*)\)$/s.exec(type.trim())?.[1]
  return fields === undefined ? undefined : splitTopLevelComma(fields).map(nestedFieldName)
}

function nestedFieldName(field: string): string {
  const quote = field.charAt(0)
  if (quote !== '`' && quote !== '"') return field.split(/\s/, 1)[0] ?? field
  return unescapeQuoted(field.slice(1, findQuoteEnd(field, 0, quote)), quote)
}
