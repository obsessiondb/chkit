import { type ColumnStatementDefinitions, cycleReleases, repairedOrder } from './column-cycle-repair.js'
import {
  type ColumnRename,
  columnDefaultReads,
  columnKey,
  columnObjectId,
  columnRenameKey,
  objectTable,
  renameObjectId,
  columnStatementReads,
  tableExpressionId,
} from './column-reads.js'
import { quoteIdentifier, renderQualifiedName } from './identifier.js'
import type { MigrationOperation, TableDefinition } from './model.js'
import { type DependencyGraph, orderByDependencies } from './object-dependencies.js'
import { compareCodePoints } from './order.js'
import { columnTypeFingerprint } from './sql.js'

const COLUMN_STATEMENTS: ReadonlySet<MigrationOperation['type']> = new Set([
  'alter_table_add_column',
  'alter_table_modify_column',
  'alter_table_drop_column',
  'alter_table_rename_column',
  'alter_table_modify_ttl',
  'alter_table_modify_sample_by',
])

export function isColumnStatement(op: MigrationOperation): boolean {
  return COLUMN_STATEMENTS.has(op.type)
}

/** ClickHouse refuses to drop a column something still reads, but RENAME COLUMN rewrites its readers to the new name. */
export function orderColumnStatements(
  operations: MigrationOperation[],
  definitions: ColumnStatementDefinitions,
  renames: readonly ColumnRename[]
): MigrationOperation[] {
  const reads = columnStatementReads(definitions.next)
  const oldReads = columnStatementReads(definitions.previous)
  // An ADD before the MODIFY that sets its TTL, and a DROP after a REMOVE TTL, only wait for the default's reads (`ttlCycleColumns`).
  const defaultReads = columnDefaultReads(definitions.next, false, columnObjectId)
  const oldDefaultReads = columnDefaultReads(definitions.previous, false, columnObjectId)
  // ALTER's check for cyclic defaults also reads lambda parameters.
  const cycleReads = columnDefaultReads(definitions.next, true, columnObjectId)
  const oldCycleReads = columnDefaultReads(definitions.previous, true, columnObjectId)
  const renamedTo = new Map(renames.map((rename) => [renameObjectId(rename), columnObjectId(rename.database, rename.table, rename.to)]))
  const statements = operations
    .filter(isColumnStatement)
    .sort((a, b) => compareCodePoints(a.key, b.key))
  const ids = statementObjectIds(statements, definitions, renames)
  const lastOf = new Map<string, number>()
  const previousOf = ids.map((id, index) => {
    const before = lastOf.get(id)
    lastOf.set(id, index)
    return before
  })

  const providers = new Map<string, number[]>()
  const releasers = new Map<string, number[]>()
  const modifies = new Map<string, number[]>()
  const append = (map: Map<string, number[]>, key: string, index: number) =>
    map.set(key, [...(map.get(key) ?? []), index])
  statements.forEach((op, index) => {
    const id = ids[index] ?? ''
    if (op.type === 'alter_table_add_column') append(providers, id, index)
    const renamed = renamedTo.get(id)
    if (op.type === 'alter_table_rename_column' && renamed !== undefined) append(providers, renamed, index)
    if (op.type === 'alter_table_modify_column') append(modifies, id, index)
    if (op.type !== 'alter_table_add_column' && op.type !== 'alter_table_rename_column') {
      const withoutTTL = op.type === 'alter_table_drop_column' && previousOf[index] !== undefined
      for (const read of (withoutTTL ? oldDefaultReads : oldReads).get(id) ?? []) append(releasers, read, index)
    }
  })

  const added = new Set(ids.filter((_, index) => statements[index]?.type === 'alter_table_add_column'))
  const releases = cycleReleases(cycleReads, oldCycleReads, added, new Set(modifies.keys()))
  const prerequisites = statements.map((op, index) => {
    const id = ids[index] ?? ''
    const found = new Set<number>()
    if (op.type !== 'alter_table_drop_column' && op.type !== 'alter_table_rename_column') {
      const withoutTTL = op.type === 'alter_table_add_column' && lastOf.get(id) !== index
      for (const read of (withoutTTL ? defaultReads : reads).get(id) ?? []) for (const other of providers.get(read) ?? []) found.add(other)
    }
    if (op.type === 'alter_table_drop_column') {
      for (const other of releasers.get(id) ?? []) found.add(other)
    }
    if (op.type === 'alter_table_modify_column' && lastOf.get(id) === index) {
      for (const column of releases.get(id) ?? []) {
        for (const other of modifies.get(column) ?? []) found.add(other)
      }
    }
    const before = previousOf[index]
    if (before !== undefined) found.add(before)
    found.delete(index)
    return [...found]
  })
  addTypeChangeOrder(prerequisites, statements, ids, operations, modifies, definitions, renames, {
    reads,
    oldReads,
    cycleReads,
    oldCycleReads,
  })

  const ordered = repairedOrder(prerequisites, statements, definitions, renames)
  let next = 0
  return operations.map((op) => (isColumnStatement(op) ? (statements[ordered[next++] ?? -1] ?? op) : op))
}

/** ClickHouse checks every expression of the table against a column's new type, and a new expression against the current type (code 43). */
function addTypeChangeOrder(
  prerequisites: number[][],
  statements: MigrationOperation[],
  ids: readonly string[],
  operations: MigrationOperation[],
  modifies: ReadonlyMap<string, number[]>,
  definitions: ColumnStatementDefinitions,
  renames: readonly ColumnRename[],
  graphs: {
    reads: DependencyGraph
    oldReads: DependencyGraph
    cycleReads: DependencyGraph
    oldCycleReads: DependencyGraph
  }
): void {
  const changes = new Map<string, number>()
  const tables = typeChangedColumns(definitions, renames).map((columns) =>
    columns.flatMap((id) => {
      const change = modifies.get(id)?.at(-1)
      if (change !== undefined) changes.set(id, change)
      return change ?? []
    })
  )
  if (changes.size === 0 || hasUnresolvedColumnStatement(statements, ids, definitions)) return
  const edges: Array<[number, number]> = []
  const kept: Array<[number, number]> = []
  statements.forEach((op, index) => {
    if (op.type === 'alter_table_rename_column') return
    const id = ids[index] ?? ''
    const before = graphs.oldReads.get(id) ?? new Set<string>()
    const after = graphs.reads.get(id) ?? new Set<string>()
    for (const read of new Set([...before, ...after])) {
      const change = changes.get(read)
      if (change === undefined) continue
      if (before.has(read) && after.has(read)) kept.push([index, change])
      else edges.push(before.has(read) ? [change, index] : [index, change])
    }
  })
  const sortAll = () =>
    orderByDependencies(
      prerequisites.map((_, index) => index),
      String,
      (key) => (prerequisites[Number(key)] ?? []).map(String)
    )
  const base = sortAll()
  const position = new Map(base.map((index, at) => [index, at]))
  const at = (index: number) => position.get(index) ?? 0
  const satisfied = (edge: [number, number]) => at(edge[1]) < at(edge[0])
  if (edges.every(satisfied)) return
  const lengths = prerequisites.map((before) => before.length)
  // The base order satisfies these, so they close no cycle.
  for (const [one, other] of kept) {
    const [first, second] = at(one) < at(other) ? [one, other] : [other, one]
    if (first !== second) prerequisites[second]?.push(first)
  }
  const waitsOn = (from: number, target: number): boolean => {
    const seen = new Set([from])
    const pending = [from]
    for (let index = pending.pop(); index !== undefined; index = pending.pop()) {
      if (index === target) return true
      for (const other of prerequisites[index] ?? []) {
        if (!seen.has(other)) {
          seen.add(other)
          pending.push(other)
        }
      }
    }
    return false
  }
  // A prerequisite that comes first in a topological order closes no cycle and keeps that order valid.
  const topological = (list: number[]): Map<number, number> | undefined => {
    const at = new Map(list.map((index, at) => [index, at]))
    const valid = prerequisites.every((before, index) => before.every((other) => (at.get(other) ?? 0) < (at.get(index) ?? 0)))
    return valid ? at : undefined
  }
  let sorted = topological(base)
  const add = ([index, other]: [number, number]) => {
    const certain = sorted !== undefined && (sorted.get(other) ?? 0) < (sorted.get(index) ?? 0)
    if (!certain && waitsOn(other, index)) return
    prerequisites[index]?.push(other)
    if (!certain) sorted = undefined
  }
  edges.sort((a, b) => Number(satisfied(b)) - Number(satisfied(a)) || a[0] - b[0] || a[1] - b[1])
  for (const edge of edges) add(edge)
  sorted = topological(sortAll())
  for (const table of tables) {
    const changed = [...table].sort((a, b) => at(a) - at(b))
    for (let i = 1; i < changed.length; i += 1) add([changed[i] ?? 0, changed[i - 1] ?? 0])
  }
  let order = sortAll()
  const cycles = { reads: graphs.cycleReads, oldReads: graphs.oldCycleReads }
  const cycling = cycleClosingTables(order, statements, ids, cycles)
  if (cycling.size > 0) {
    revertCyclingTables(prerequisites, lengths, ids, cycling)
    order = sortAll()
  }
  // An ADD COLUMN appends the column and a DROP can remove the one an ADD replaces, so these keep their order.
  const types = new Set(changes.values())
  const addOrDrop = (index: number) =>
    statements[index]?.type === 'alter_table_add_column' || statements[index]?.type === 'alter_table_drop_column'
  const fixed = (list: number[]) =>
    [list.filter(addOrDrop).join(), list.filter((index) => types.has(index)).join()].join(';')
  // Each statement must stay in the run of slots between the same other operations.
  const runs: number[] = []
  let run = 0
  let previousIsColumn = false
  for (const op of operations) {
    if (isColumnStatement(op)) runs.push(run)
    else if (previousIsColumn) run += 1
    previousIsColumn = isColumnStatement(op)
  }
  const moved = order.some((index, slot) => runs[slot] !== runs[at(index)])
  if (moved || fixed(order) !== fixed(base)) {
    prerequisites.forEach((before, index) => {
      before.length = lengths[index] ?? before.length
    })
  }
}

/** When the statements of two tables interleave, the cycle repair of one can move the other's past another operation: then all are dropped. */
function revertCyclingTables(
  prerequisites: number[][],
  lengths: readonly number[],
  ids: readonly string[],
  cycling: ReadonlySet<string>
): void {
  const tables = ids.map(objectTable)
  const blocks = tables.filter((table, index) => table !== tables[index - 1]).length
  const interleaved = blocks > new Set(tables).size
  prerequisites.forEach((before, index) => {
    if (interleaved || cycling.has(tables[index] ?? '')) before.length = lengths[index] ?? before.length
  })
}

function hasUnresolvedColumnStatement(
  statements: MigrationOperation[],
  ids: readonly string[],
  definitions: ColumnStatementDefinitions
): boolean {
  const columns = new Set<string>()
  for (const def of [...definitions.previous, ...definitions.next]) {
    if (def.kind !== 'table') continue
    for (const column of def.columns) columns.add(columnObjectId(def.database, def.name, column.name))
  }
  return statements.some(
    (op, index) =>
      (op.type === 'alter_table_add_column' || op.type === 'alter_table_modify_column') && !columns.has(ids[index] ?? '')
  )
}

/** Sees more reads than ClickHouse (a REMOVE before the last statement is not replayed), never fewer. */
function cycleClosingTables(
  order: number[],
  statements: MigrationOperation[],
  ids: readonly string[],
  graphs: { reads: DependencyGraph; oldReads: DependencyGraph }
): Set<string> {
  const cycling = new Set<string>()
  const current = new Map<string, ReadonlySet<string>>(graphs.oldReads)
  const last = new Map(ids.map((id, index) => [id, index]))
  for (const index of order) {
    const op = statements[index]
    const id = ids[index]
    if (op === undefined || id === undefined) continue
    if (op.type === 'alter_table_drop_column') current.delete(id)
    if (op.type !== 'alter_table_add_column' && op.type !== 'alter_table_modify_column') continue
    if (last.get(id) !== index) continue
    current.set(id, graphs.reads.get(id) ?? new Set<string>())
    const table = objectTable(id)
    if (cycling.has(table)) continue
    const seen = new Set<string>()
    const pending = [...(current.get(id) ?? [])]
    for (let column = pending.pop(); column !== undefined; column = pending.pop()) {
      if (column === id) {
        cycling.add(table)
        break
      }
      if (seen.has(column)) continue
      seen.add(column)
      pending.push(...(current.get(column) ?? []))
    }
  }
  return cycling
}

function typeChangedColumns(definitions: ColumnStatementDefinitions, renames: readonly ColumnRename[]): string[][] {
  const tableId = (database: string, name: string) => JSON.stringify([database, name])
  const renamed = new Set(renames.map((rename) => tableId(rename.database, rename.table)))
  const previous = new Map<string, TableDefinition>()
  for (const def of definitions.previous) if (def.kind === 'table') previous.set(tableId(def.database, def.name), def)
  const changed: string[][] = []
  for (const def of definitions.next) {
    if (def.kind !== 'table' || renamed.has(tableId(def.database, def.name))) continue
    const keys: string[] = []
    changed.push(keys)
    const oldColumns = new Map((previous.get(tableId(def.database, def.name))?.columns ?? []).map((column) => [column.name, column]))
    for (const column of def.columns) {
      const oldColumn = oldColumns.get(column.name)
      if (oldColumn !== undefined && columnTypeFingerprint(oldColumn) !== columnTypeFingerprint(column)) {
        keys.push(columnObjectId(def.database, def.name, column.name))
      }
    }
  }
  return changed
}

/** Keys of two tables can be the same (see `columnObjectId`); the statement's SQL then decides. */
export function statementObjectIds(
  statements: MigrationOperation[],
  definitions: ColumnStatementDefinitions,
  renames: readonly ColumnRename[]
): string[] {
  type Candidate = { id: string; matches: (sql: string) => boolean }
  const candidates = new Map<string, Candidate[]>()
  const add = (kind: string, key: string, candidate: Candidate) => {
    const slot = JSON.stringify([kind, key])
    const list = candidates.get(slot) ?? []
    if (!list.some((other) => other.id === candidate.id)) list.push(candidate)
    candidates.set(slot, list)
  }
  for (const def of [...definitions.previous, ...definitions.next]) {
    if (def.kind !== 'table') continue
    const prefix = `ALTER TABLE ${renderQualifiedName(def.database, def.name)} `
    const matches = (sql: string) => sql.startsWith(prefix)
    for (const column of def.columns) {
      add('column', columnKey({ database: def.database, table: def.name }, column.name), {
        id: columnObjectId(def.database, def.name, column.name),
        matches,
      })
    }
    for (const kind of ['ttl', 'sample_by'] as const) {
      add(kind, `table:${def.database}.${def.name}:${kind}`, { id: tableExpressionId(kind, def.database, def.name), matches })
    }
  }
  for (const rename of renames) {
    const sql = `ALTER TABLE ${renderQualifiedName(rename.database, rename.table)} RENAME COLUMN IF EXISTS ${quoteIdentifier(rename.from)} TO ${quoteIdentifier(rename.to)};`
    add('rename', columnRenameKey(rename), { id: renameObjectId(rename), matches: (other) => other === sql })
  }
  const kindOf = (op: MigrationOperation) => {
    if (op.type === 'alter_table_modify_ttl') return 'ttl'
    if (op.type === 'alter_table_modify_sample_by') return 'sample_by'
    return op.type === 'alter_table_rename_column' ? 'rename' : 'column'
  }
  return statements.map((op) => {
    const slot = JSON.stringify([kindOf(op), op.key])
    const found = candidates.get(slot) ?? []
    const matching = found.length === 1 ? found : found.filter((candidate) => candidate.matches(op.sql))
    return matching.length === 1 && matching[0] !== undefined ? matching[0].id : slot
  })
}
