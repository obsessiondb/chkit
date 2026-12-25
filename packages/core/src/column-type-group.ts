import type { ColumnStatementDefinitions } from './column-cycle-repair.js'
import { parseColumnDefault, renderDefault } from './column-default.js'
import { castColumnReads, columnObjectId, objectTable, tableExpressionId } from './column-reads.js'
import { normalizeColumn } from './column-shape.js'
import { isNullableType } from './cutover.js'
import type { ColumnDefinition, MigrationOperation, SchemaDefinition, TableDefinition } from './model.js'
import { type DependencyGraph, orderByDependencies } from './object-dependencies.js'
import { renderAlterModifyColumn, renderColumnType } from './sql.js'

interface TypeGroupInput {
  /** The column statements in key order; a type change that takes other columns gets its new SQL here. */
  statements: MigrationOperation[]
  ids: readonly string[]
  /** Statement → the statements that must run before it, without the type-change order. */
  required: readonly number[][]
  /** Statement slot → its run of slots between the other operations. */
  slotRuns: readonly number[]
  definitions: ColumnStatementDefinitions
  /** Per table, the ids of the columns whose type changes. */
  changed: readonly string[][]
  reads: DependencyGraph
  oldReads: DependencyGraph
  closesCycle: (order: number[], grouped: ReadonlyMap<number, readonly string[]>) => boolean
}

const NO_READS: ReadonlySet<string> = new Set()

/**
 * Sets the changed expressions that read a column X in the ALTER that changes
 * the type of X, where the order alone may not fit (#927): the old expression
 * may reject the new type and the new expression the old type, and nothing
 * here can tell. One ALTER replaces both at once, so inserts never see a
 * missing default. ClickHouse 26.3 checks its new expressions against the new
 * type of a column that the ALTER gives an expression, and against the old
 * type of any other. They read the latter through a cast to the new type: the
 * cast the type change itself needs, and no change once it ran. The column's
 * own MODIFY then runs after every type change it reads and sets the
 * expression as declared.
 *
 * An expression whose reads are not certain (`castColumnReads`) stays out. A
 * table keeps its `order` when the group would break a prerequisite, close a
 * default cycle, reorder ADDs and DROPs, move past another operation, or put
 * any other reader on the other side of a type change.
 */
export function groupTypeChanges(order: number[], input: TypeGroupInput): number[] {
  const result = [...order]
  const tables = tablesById(input.definitions.next)
  const previous = tablesById(input.definitions.previous)
  const slots = new Map<string, number[]>()
  order.forEach((index, slot) => {
    const table = objectTable(input.ids[index] ?? '[]')
    const found = slots.get(table)
    if (found === undefined) slots.set(table, [slot])
    else found.push(slot)
  })
  for (const changed of input.changed) {
    const table = objectTable(changed[0] ?? '[]')
    const def = tables.get(table)
    const oldDef = previous.get(table)
    if (changed.length > 0 && def && oldDef) groupTable(result, input, slots.get(table) ?? [], changed, def, oldDef)
  }
  return result
}

function tablesById(definitions: SchemaDefinition[]): Map<string, TableDefinition> {
  return new Map(definitions.flatMap((def) =>
    def.kind === 'table' ? [[objectTable(columnObjectId(def.database, def.name, '')), def]] : []
  ))
}

function groupTable(
  order: number[],
  { statements, ids, required, slotRuns, reads, oldReads, closesCycle }: TypeGroupInput,
  slots: readonly number[],
  changed: readonly string[],
  def: TableDefinition,
  oldDef: TableDefinition
): void {
  const own = slots.map((slot) => order[slot] ?? 0)
  const position = new Map(own.map((index, at) => [index, at]))
  const at = (index: number) => position.get(index) ?? 0
  const columnId = (name: string) => columnObjectId(def.database, def.name, name)
  const columns = new Map(def.columns.map((column) => [columnId(column.name), column]))
  const oldColumns = new Map(oldDef.columns.map((column) => [columnId(column.name), column]))
  // Each column's MODIFY of its whole definition, the last of its statements.
  const modifies = new Map<string, number>()
  for (const index of own) {
    const column = columns.get(ids[index] ?? '')
    if (column && statements[index]?.sql === renderAlterModifyColumn(def, column)) modifies.set(ids[index] ?? '', index)
  }
  const types = new Map<string, ColumnDefinition>()
  for (const id of changed) {
    const column = columns.get(id)
    if (column && modifies.has(id)) types.set(id, column)
  }
  const typesRead = (id: string) =>
    [...new Set([...(oldReads.get(id) ?? NO_READS), ...(reads.get(id) ?? NO_READS)])].filter((read) => types.has(read))

  // Column → the type change whose ALTER also sets it.
  const groupOf = new Map<string, number>()
  const typeChange = (id: string) => groupOf.get(id) ?? modifies.get(id) ?? 0
  const defaultChanges = (id: string): boolean => {
    const old = oldColumns.get(id)
    const next = columns.get(id)
    return old !== undefined && next !== undefined && normalizeColumn(old).default !== normalizeColumn(next).default
  }
  const unordered = (id: string, index: number, read: string): boolean => {
    const before = oldReads.get(id)?.has(read)
    const after = reads.get(id)?.has(read)
    if (before && after) return defaultChanges(id)
    return before ? at(typeChange(read)) < at(index) : at(index) < at(typeChange(read))
  }
  const addsAndDrops = own.filter((index) => /_(add|drop)_column$/.test(statements[index]?.type ?? ''))
  const previousAddOrDrop = new Map(addsAndDrops.map((index, i) => [index, addsAndDrops[i - 1]]))
  // Whether `index` needs an ADD that itself reads a type this `change` sets, so it can't join that ALTER.
  const needsLaterAdd = (index: number, change: number): boolean => {
    const seen = new Set([index])
    for (const statement of seen) {
      const id = ids[statement] ?? ''
      if (
        statements[statement]?.type === 'alter_table_add_column'
          && typesRead(id).some((type) => typeChange(type) === change && at(modifies.get(type) ?? 0) < at(statement))
      ) return true
      for (const other of required[statement] ?? []) seen.add(other)
      const previous = previousAddOrDrop.get(statement)
      if (previous !== undefined) seen.add(previous)
    }
    return false
  }
  // Whether a cast reads what the type change stores. A default gets in the way: ClickHouse evaluates the
  // cast on a constant one (an EPHEMERAL column always has one), and omitted values or NULL become the new one.
  const castable = (id: string): boolean =>
    [oldColumns.get(id), columns.get(id)].every((column) => column?.default === undefined && column?.defaultKind !== 'EPHEMERAL')
  const names = new Set(def.columns.map((column) => column.name))
  const casted = new Map<string, ColumnDefinition>()
  const readers = [...modifies.keys()].filter((id) => typesRead(id).length > 0)
  for (const id of orderByDependencies(readers, String, typesRead)) {
    const index = modifies.get(id) ?? 0
    const read = typesRead(id)
    if (!read.some((type) => unordered(id, index, type))) continue
    const column = columns.get(id)
    const change = read.map(typeChange).reduce((first, other) => (at(other) < at(first) ? other : first))
    if (needsLaterAdd(index, change)) continue
    if (read.some((type) => typeChange(type) !== change && reads.get(id)?.has(type) && !castable(type))) continue
    const readTypes = new Map(read.flatMap((type): Array<[ColumnDefinition, boolean]> => {
      const other = types.get(type)
      return other === undefined ? [] : [[other, other.default === undefined || typeChange(type) !== change]]
    }))
    const cast = column && castTypes(column, readTypes, names)
    if (cast === undefined) continue
    casted.set(id, cast)
    groupOf.set(id, change)
  }
  if (groupOf.size === 0) return

  const before = new Map(own.map((index): [number, number[]] => [index, []]))
  const run = (first: number, second: number) => {
    if (first !== second) before.get(second)?.push(first)
  }
  for (const index of own) for (const other of required[index] ?? []) if (at(other) < at(index)) run(other, index)
  for (const [i, index] of addsAndDrops.entries()) run(addsAndDrops[i - 1] ?? index, index)
  // Every other expression keeps its side of each type change it reads, and their order.
  const expressions = new Set([
    ...columns.keys(),
    ...oldColumns.keys(),
    tableExpressionId('ttl', def.database, def.name),
    tableExpressionId('sample_by', def.database, def.name),
  ])
  const statementsOf = new Map<string, number[]>()
  for (const index of own) statementsOf.set(ids[index] ?? '', [...(statementsOf.get(ids[index] ?? '') ?? []), index])
  for (const id of expressions) {
    if (groupOf.has(id)) continue
    const read = typesRead(id).sort((a, b) => at(modifies.get(a) ?? 0) - at(modifies.get(b) ?? 0))
    for (const [i, type] of read.entries()) run(typeChange(read[i - 1] ?? type), typeChange(type))
    for (const index of statementsOf.get(id) ?? []) {
      for (const type of read) {
        if (at(index) < at(modifies.get(type) ?? 0)) run(index, typeChange(type))
        else run(typeChange(type), index)
      }
    }
  }
  // Every expression, old or new, keeps its side of each statement that changes or removes a default it reads:
  // it may not accept the other one. An omitted column is filled from its own default, so what that reads counts
  // too, and so does its type: an omitted number is 0, an omitted String ''.
  const defaultStatements = (id: string, direct: boolean): number[] => {
    const old = oldColumns.get(id)
    const nullable = old !== undefined && isNullableType(renderColumnType(old))
    const setsDefault = nullable || (types.has(id) ? !direct : defaultChanges(id))
    return (statementsOf.get(id) ?? []).filter((index) => setsDefault || index !== modifies.get(id))
  }
  const statementOf = (id: string, index: number) => (index === modifies.get(id) ? typeChange(id) : index)
  const reached = (direct: ReadonlySet<string>): ReadonlySet<string> => {
    const seen = new Set(direct)
    for (const read of seen) {
      for (const other of [...(oldReads.get(read) ?? NO_READS), ...(reads.get(read) ?? NO_READS)]) seen.add(other)
    }
    return seen
  }
  for (const id of expressions) {
    for (const [graph, after] of [[reads, true], [oldReads, false]] as const) {
      const direct = graph.get(id) ?? NO_READS
      for (const read of reached(direct)) {
        for (const other of defaultStatements(read, direct.has(read))) {
          for (const index of statementsOf.get(id) ?? []) {
            if (after && at(other) < at(index)) run(statementOf(read, other), statementOf(id, index))
            if (!after && at(index) < at(other)) run(statementOf(id, index), statementOf(read, other))
          }
        }
      }
    }
  }
  const grouped = new Map<number, string[]>()
  for (const [id, change] of groupOf) {
    const index = modifies.get(id) ?? 0
    grouped.set(change, [...(grouped.get(change) ?? []), id])
    run(change, index)
    for (const read of typesRead(id)) {
      if (oldReads.get(id)?.has(read)) run(change, typeChange(read))
      if (reads.get(id)?.has(read)) run(typeChange(read), index)
    }
    for (const other of required[index] ?? []) run(other, change)
  }

  const sorted = orderByDependencies(own, String, (key) => (before.get(Number(key)) ?? []).map(String))
  const sortedAt = new Map(sorted.map((index, at) => [index, at]))
  const valid = sorted.every((index, i) =>
    slotRuns[slots[i] ?? 0] === slotRuns[slots[at(index)] ?? 0]
      && (before.get(index) ?? []).every((other) => (sortedAt.get(other) ?? 0) < i)
  )
  if (!valid || closesCycle(sorted, grouped)) return
  sorted.forEach((index, i) => {
    order[slots[i] ?? 0] = index
  })
  for (const [change, members] of grouped) {
    const op = statements[change]
    const column = columns.get(ids[change] ?? '')
    if (op && column) statements[change] = { ...op, sql: renderAlterModifyColumn(def, column, ...members.flatMap((id) => casted.get(id) ?? [])) }
  }
}

/**
 * `column` with its expression reading the `types` marked true through a cast
 * to their new type, or undefined when it may not read one of `types` at all.
 */
function castTypes(
  column: ColumnDefinition,
  types: ReadonlyMap<ColumnDefinition, boolean>,
  names: ReadonlySet<string>
): ColumnDefinition | undefined {
  // MODIFY COLUMN without an expression keeps the old one.
  if (column.default === undefined) return undefined
  if (parseColumnDefault(column.default).kind === 'literal') return column
  const casts = new Map([...types].map(([type, cast]) => [type.name, cast ? renderColumnType(type) : undefined]))
  const expression = castColumnReads(renderDefault(column.default), casts, names)
  return expression === undefined ? undefined : { ...column, default: { expression } }
}

/** Undoes `groupTypeChanges` in `statements` that are ordered again (the CLI adds renames after planning). */
export function withoutGroupedColumns(statements: MigrationOperation[], ids: readonly string[], next: SchemaDefinition[]): void {
  const grouped = new Map<string, number>()
  statements.forEach((op, index) => {
    if (op.type === 'alter_table_modify_column' && op.sql.includes(', MODIFY COLUMN ')) grouped.set(ids[index] ?? '', index)
  })
  if (grouped.size === 0) return
  for (const def of next) {
    if (def.kind !== 'table') continue
    for (const column of def.columns) {
      const index = grouped.get(columnObjectId(def.database, def.name, column.name))
      const op = index === undefined ? undefined : statements[index]
      const sql = renderAlterModifyColumn(def, column)
      if (index !== undefined && op?.sql.startsWith(`${sql.slice(0, -1)}, MODIFY COLUMN `)) statements[index] = { ...op, sql }
    }
  }
}
