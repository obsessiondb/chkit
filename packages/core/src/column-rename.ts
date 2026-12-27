import { canonicalizeDefinition } from './canonical.js'
import type { ColumnStatementDefinitions } from './column-cycle-repair.js'
import { parseColumnDefault, renderDefault } from './column-default.js'
import { type ColumnRename, renameReads, tableId } from './column-reads.js'
import { normalizeColumn, shapeKey } from './column-shape.js'
import { diffByName } from './diff-primitives.js'
import { ChxValidationError, type ColumnDefaultValue, type SchemaDefinition, type TableDefinition } from './model.js'

/**
 * `previous` as it is once the renames have run, for each table with a renamed
 * column that changes in another way too. ClickHouse also rewrites the
 * expressions that read a renamed column. Every other definition is returned
 * as it is.
 */
export function renameChangedColumns(
  { previous, next }: ColumnStatementDefinitions,
  renames: readonly ColumnRename[]
): SchemaDefinition[] {
  if (renames.length === 0) return previous
  const target = new Map(next.flatMap((def) => (def.kind === 'table' ? [[tableId(def.database, def.name), def]] : [])))
  return previous.map((def) => {
    if (def.kind !== 'table') return def
    const id = tableId(def.database, def.name)
    const names = new Map(renames.flatMap((rename) => (tableId(rename.database, rename.table) === id ? [[rename.from, rename.to]] : [])))
    const after = target.get(id)
    if (names.size === 0 || !after) return def
    const parts: ColumnPartRead[] = []
    const renamed = renameTableColumns(def, names, parts)
    const renamedTo = new Set(names.values())
    const changed = changedColumns(renamed, after).some(({ name }) => renamedTo.has(name))
    // Without another change, a statement that stops reading the part runs before the rename.
    const kept: ColumnPartRead[] = []
    if (!changed) renameTableColumns(after, new Map([...renamedTo].map((name) => [name, name])), kept)
    const blocked = changed ? parts : parts.filter((part) => kept.some(({ to, id }) => to === part.to && id === part.id))
    if (blocked.length > 0) {
      throw new ChxValidationError(blocked.map(({ column, to, reader }) => ({
        code: 'column_rename_part_read', kind: 'table', database: def.database, name: def.name,
        message: `Cannot rename column ${def.database}.${def.name}.${column} to ${to} in this migration: ${reader} reads a part of it, and ClickHouse does not rename that read. Generate and apply a migration that removes this expression first.`,
      })))
    }
    if (!changed) return def
    return renamed
  })
}

export function changedColumns(oldDef: TableDefinition, newDef: TableDefinition) {
  const columns = (def: TableDefinition) => (canonicalizeDefinition(def) as TableDefinition).columns
  return diffByName(columns(oldDef), columns(newDef), (column) => column.name,
    (left, right) => shapeKey(normalizeColumn(left)) === shapeKey(normalizeColumn(right))).changed
}

interface ColumnPartRead {
  column: string
  to: string
  reader: string
  /** The reader under its new name. */
  id: string
}

function renameTableColumns(def: TableDefinition, names: ReadonlyMap<string, string>, parts: ColumnPartRead[]): TableDefinition {
  const columns = new Set(def.columns.map((column) => column.name))
  const rewrite = (sql: string, reader: string, id = reader) =>
    renameReads(sql, columns, names, (column) => parts.push({ column, to: names.get(column) ?? column, reader, id }))
  const rewriteDefault = (value: ColumnDefaultValue, column: string): ColumnDefaultValue =>
    parseColumnDefault(value).kind === 'expression'
      ? { expression: rewrite(renderDefault(value), `the expression of column ${column}`, JSON.stringify(['column', names.get(column) ?? column])) }
      : value
  return {
    ...def,
    columns: def.columns.map((column) => ({
      ...column,
      name: names.get(column.name) ?? column.name,
      ...(column.default === undefined ? {} : { default: rewriteDefault(column.default, column.name) }),
      ...(column.ttl === undefined ? {} : { ttl: rewrite(column.ttl, `the TTL of column ${column.name}`, JSON.stringify(['column_ttl', names.get(column.name) ?? column.name])) }),
    })),
    ...(def.ttl === undefined ? {} : { ttl: rewrite(def.ttl, 'the table TTL') }),
    ...(def.sampleBy === undefined ? {} : { sampleBy: rewrite(def.sampleBy, 'the sampling key') }),
  }
}
