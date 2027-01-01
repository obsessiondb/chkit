import {
  type ColumnRename,
  columnKey,
  columnRenameKey,
  plainFacts,
  tableId,
} from './column-reads.js'
import { normalizeColumn, shapeKey } from './column-shape.js'
import { EXPRESSION_KEYWORDS, LITERAL_WORDS } from './expression-keywords.js'
import { heapPop, heapPush, heapify } from './heap.js'
import type { ColumnDefinition, MigrationOperation, SchemaDefinition } from './model.js'
import { orderByDependencies, stronglyConnectedComponents, type DependencyGraph } from './object-dependencies.js'
import { compareCodePoints } from './order.js'

export interface ColumnStatementDefinitions {
  previous: SchemaDefinition[]
  next: SchemaDefinition[]
}

/** For each `modified` column, the columns whose MODIFY must run first: ClickHouse rejects an expression that closes a cycle with an old one. */
export function cycleReleases(
  reads: DependencyGraph,
  oldReads: DependencyGraph,
  added: ReadonlySet<string>,
  modified: ReadonlySet<string>
): Map<string, string[]> {
  const cyclic = onCycles(reads, oldReads)
  const leadsFrom = new Map<string, string[]>()
  for (const [column, columnReads] of reads) {
    if (!cyclic.has(column)) continue
    const follow = added.has(column)
    for (const read of columnReads) {
      if (cyclic.has(read) && (follow || oldReads.get(column)?.has(read))) {
        const from = leadsFrom.get(read)
        if (from === undefined) leadsFrom.set(read, [column])
        else from.push(column)
      }
    }
  }
  const closure = (from: string, next: (column: string) => Iterable<string>): Set<string> => {
    const seen = new Set([from])
    const pending = [from]
    for (let column = pending.pop(); column !== undefined; column = pending.pop()) {
      for (const other of next(column)) {
        if (cyclic.has(other) && !seen.has(other)) {
          seen.add(other)
          pending.push(other)
        }
      }
    }
    return seen
  }
  const stableReads = (column: string) =>
    [...(reads.get(column) ?? [])].filter((read) => oldReads.get(column)?.has(read))
  // Each closure is searched and let go, so memory stays linear in the reads.
  const droppedBy = new Map<string, string[]>()
  for (const breaker of [...modified].sort(compareCodePoints)) {
    if (!cyclic.has(breaker)) continue
    for (const dropped of oldReads.get(breaker) ?? []) {
      if (reads.get(breaker)?.has(dropped) || !cyclic.has(dropped)) continue
      const breakers = droppedBy.get(dropped)
      if (breakers === undefined) droppedBy.set(dropped, [breaker])
      else breakers.push(breaker)
    }
  }
  const released = new Map<string, Set<string>>()
  for (const [dropped, breakers] of droppedBy) {
    const back = closure(dropped, stableReads)
    for (const breaker of breakers) {
      let leadsToBreaker: Set<string> | undefined
      for (const key of back) {
        if (key === breaker || !modified.has(key)) continue
        leadsToBreaker ??= closure(breaker, (column) => leadsFrom.get(column) ?? [])
        const target = leadsToBreaker
        if ([...(reads.get(key) ?? [])].some((read) => target.has(read))) {
          released.set(key, (released.get(key) ?? new Set<string>()).add(breaker))
        }
      }
    }
  }
  return new Map([...released].map(([key, breakers]) => [key, [...breakers]]))
}

function onCycles(reads: DependencyGraph, oldReads: DependencyGraph): Set<string> {
  const readsOf = new Map<string, Set<string>>()
  const readBy = new Map<string, Set<string>>()
  const link = (map: Map<string, Set<string>>, from: string, to: string) =>
    map.set(from, (map.get(from) ?? new Set<string>()).add(to))
  for (const graph of [reads, oldReads]) {
    for (const [column, columnReads] of graph) {
      for (const read of columnReads) {
        link(readsOf, column, read)
        link(readBy, read, column)
      }
    }
  }
  const left = new Set([...readsOf.keys()].filter((column) => readBy.has(column)))
  const outs = new Map([...left].map((column) => [column, [...(readsOf.get(column) ?? [])].filter((read) => left.has(read)).length]))
  const ins = new Map([...left].map((column) => [column, [...(readBy.get(column) ?? [])].filter((other) => left.has(other)).length]))
  const pending = [...left].filter((column) => outs.get(column) === 0 || ins.get(column) === 0)
  for (let column = pending.pop(); column !== undefined; column = pending.pop()) {
    if (!left.delete(column)) continue
    for (const read of readsOf.get(column) ?? []) {
      const count = (ins.get(read) ?? 0) - 1
      ins.set(read, count)
      if (count === 0 && left.has(read)) pending.push(read)
    }
    for (const other of readBy.get(column) ?? []) {
      const count = (outs.get(other) ?? 0) - 1
      outs.set(other, count)
      if (count === 0 && left.has(other)) pending.push(other)
    }
  }
  return left
}

/** For tests that bound the work; chkit-py counts the same units. */
export const cycleRepairWork = { units: 0 }

/** A table keeps its sorted order when its reads are uncertain, its keys are ambiguous or its replay runs out of work. */
export function repairedOrder(
  prerequisites: number[][],
  statements: MigrationOperation[],
  definitions: ColumnStatementDefinitions,
  renames: readonly ColumnRename[]
): number[] {
  cycleRepairWork.units = 0
  // Index order makes the work, and where the budget ends, the same in chkit-py.
  prerequisites = prerequisites.map((before) => [...before].sort((a, b) => a - b))
  const sorted = orderByDependencies(
    prerequisites.map((_, index) => index),
    String,
    (key) => (prerequisites[Number(key)] ?? []).map(String)
  )
  const columns = statementColumns(statements, definitions)
  const excluded = new Set(columns.ambiguous)
  const renamed = renamedColumns(renames, definitions)
  for (const table of renamed.excluded) excluded.add(table)
  // The repair must not move a statement of a table that keeps its sorted order.
  const component = connectedStatements(prerequisites)
  const owners = statementTables(statements, columns.of, definitions, renames)
  const tablesOf = new Map<number, Set<string | undefined>>()
  component.forEach((root, index) => {
    const tables = tablesOf.get(root)
    if (tables === undefined) tablesOf.set(root, new Set([owners[index]]))
    else tables.add(owners[index])
  })
  for (const tables of tablesOf.values()) {
    if (tables.size > 1) for (const table of tables) if (table !== undefined) excluded.add(table)
  }
  const active = new Set<string>()
  for (const column of columns.of) {
    if (column !== undefined && !excluded.has(column.table)) active.add(column.table)
  }
  if (active.size === 0) return sorted
  const oldPlain = plainFacts(definitions.previous, active)
  const newPlain = plainFacts(definitions.next, active)
  for (const [table, graph] of oldPlain.plain) oldPlain.plain.set(table, renamedGraph(graph, renamed.ids))
  for (const table of [...oldPlain.uncertain, ...newPlain.uncertain]) active.delete(table)
  const candidates = new Map<string, Set<string>>()
  const size = new Map<string, number>()
  const initial = new Map<string, Array<[string, ReadonlySet<string>]>>()
  for (const table of active) {
    const graphs = [oldPlain.plain.get(table), newPlain.plain.get(table)].filter((graph) => graph !== undefined)
    const found = cycleCandidates(graphs)
    if (found.size === 0) continue
    candidates.set(table, found)
    let total = found.size
    for (const graph of graphs) {
      for (const [column, reads] of graph) if (found.has(column)) total += reads.size
    }
    size.set(table, total)
    initial.set(
      table,
      [...(oldPlain.plain.get(table) ?? [])].filter(([column]) => found.has(column))
    )
  }
  const replayed = new Map<string, number[]>()
  const ids = columns.of.map((column) => column?.id)
  sorted.forEach((index) => {
    const column = columns.of[index]
    if (column === undefined || !candidates.get(column.table)?.has(column.id)) return
    const list = replayed.get(column.table)
    if (list === undefined) replayed.set(column.table, [index])
    else list.push(index)
  })
  if (replayed.size === 0) return sorted
  const changes = replayChanges(statements, columns.of, newPlain.plain)
  const groups = stronglyConnectedComponents(prerequisites).map((members) => [...members].sort((a, b) => a - b))
  const groupOf = new Array<number>(prerequisites.length).fill(0)
  groups.forEach((members, group) => {
    for (const member of members) groupOf[member] = group
  })
  const connected = new Map<number, number[]>()
  component.forEach((root, index) => {
    const list = connected.get(root)
    if (list === undefined) connected.set(root, [index])
    else list.push(index)
  })
  const added: Array<[number, number]> = []
  for (const [table, list] of replayed) {
    const roots = [...new Set(list.map((index) => component[index] ?? index))]
    const scheduled = roots.flatMap((root) => connected.get(root) ?? []).sort((a, b) => a - b)
    let total = size.get(table) ?? 0
    for (const index of scheduled) total += prerequisites[index]?.length ?? 0
    const changed = new Set<string>()
    for (const index of list) {
      if (changes.has(index) || statements[index]?.type === 'alter_table_drop_column') changed.add(ids[index] ?? '')
    }
    const replay = defaultReplay(initial.get(table) ?? [], 8 * total + 1024, changed)
    const edges = breakClosedCycles(scheduled, new Set(list), statements, prerequisites, groups, groupOf, ids, changes, replay)
    cycleRepairWork.units += replay.used()
    if (edges !== undefined) added.push(...edges)
  }
  if (added.length === 0) return sorted
  const extended = prerequisites.map((before) => [...before])
  for (const [target, breaker] of added) extended[target]?.push(breaker)
  return groupOrder(extended, groups, groupOf)
}

/** RENAME COLUMN rewrites the expressions that read the column, but ClickHouse 26.3 turns a read of one renamed to `true` or `not` into the literal or operator, and renames nested columns differently. */
function renamedColumns(
  renames: readonly ColumnRename[],
  definitions: ColumnStatementDefinitions
): { ids: Map<string, string>; excluded: Set<string> } {
  const names = (defs: SchemaDefinition[]) => {
    const byTable = new Map<string, Set<string>>()
    for (const def of defs) {
      if (def.kind === 'table') byTable.set(tableId(def.database, def.name), new Set(def.columns.map((column) => column.name)))
    }
    return byTable
  }
  const before = names(definitions.previous)
  const after = names(definitions.next)
  const ids = new Map<string, string>()
  const excluded = new Set<string>()
  const seen = new Map<string, Set<string>>()
  const modelled = (name: string) => {
    const lower = name.toLowerCase()
    return !name.includes('.') && !LITERAL_WORDS.has(lower) && !EXPRESSION_KEYWORDS.has(lower)
  }
  for (const rename of renames) {
    const table = tableId(rename.database, rename.table)
    const used = seen.get(table) ?? new Set<string>()
    seen.set(table, used)
    const clean =
      modelled(rename.from) &&
      modelled(rename.to) &&
      before.get(table)?.has(rename.from) === true &&
      before.get(table)?.has(rename.to) === false &&
      after.get(table)?.has(rename.to) === true &&
      after.get(table)?.has(rename.from) === false &&
      !used.has(rename.from) &&
      !used.has(rename.to)
    used.add(rename.from)
    used.add(rename.to)
    if (!clean) excluded.add(table)
    ids.set(`${table}\u0000${rename.from}`, `${table}\u0000${rename.to}`)
  }
  return { ids, excluded }
}

function renamedGraph(graph: Map<string, Set<string>>, ids: ReadonlyMap<string, string>): Map<string, Set<string>> {
  if (ids.size === 0) return graph
  const name = (column: string) => ids.get(column) ?? column
  return new Map([...graph].map(([column, reads]) => [name(column), new Set([...reads].map(name))]))
}

function groupOrder(prerequisites: number[][], groups: number[][], groupOf: number[]): number[] {
  const remaining = groups.map(() => 0)
  const dependents = prerequisites.map((): number[] => [])
  prerequisites.forEach((before, index) => {
    for (const other of before) {
      const group = groupOf[index] ?? 0
      if (groupOf[other] === group) continue
      remaining[group] = (remaining[group] ?? 0) + 1
      dependents[other]?.push(index)
    }
  })
  const groupAt = new Map(groups.map((members, group) => [members[0] ?? 0, group]))
  const ready = groups.flatMap((members, group) => (remaining[group] === 0 ? [members[0] ?? 0] : [])).sort((a, b) => a - b)
  const order: number[] = []
  heapify(ready)
  for (let first = heapPop(ready); first !== undefined; first = heapPop(ready)) {
    const members = groups[groupAt.get(first) ?? 0] ?? []
    order.push(...members)
    for (const member of members) {
      for (const other of dependents[member] ?? []) {
        const waiting = groupOf[other] ?? 0
        remaining[waiting] = (remaining[waiting] ?? 0) - 1
        const firstOf = groups[waiting]?.[0] ?? 0
        if (remaining[waiting] === 0) heapPush(ready, firstOf)
      }
    }
  }
  return order
}

/** A breaker that already waits for the statement is skipped, so the edges never form a new cycle. */
function breakClosedCycles(
  scheduled: number[],
  replayed: ReadonlySet<number>,
  statements: MigrationOperation[],
  prerequisites: number[][],
  groups: number[][],
  groupOf: number[],
  columns: ReadonlyArray<string | undefined>,
  changes: ReadonlyMap<number, ReadonlySet<string>>,
  replay: DefaultReplay
): Array<[number, number]> | undefined {
  const added: Array<[number, number]> = []
  const extra = new Map<number, number[]>()
  const changing = new Map<string, number[]>()
  for (const index of scheduled) {
    const column = columns[index]
    if (column === undefined || !replayed.has(index) || !changes.has(index)) continue
    const list = changing.get(column)
    if (list === undefined) changing.set(column, [index])
    else list.push(index)
  }
  const remaining = new Map<number, number>()
  const dependents = new Map<number, number[]>()
  const wait = (index: number, other: number) => {
    const group = groupOf[index] ?? 0
    if (groupOf[other] === group) return
    remaining.set(group, (remaining.get(group) ?? 0) + 1)
    const list = dependents.get(other)
    if (list === undefined) dependents.set(other, [index])
    else list.push(index)
  }
  const ownGroups = new Set<number>()
  for (const index of scheduled) {
    ownGroups.add(groupOf[index] ?? 0)
    for (const other of prerequisites[index] ?? []) wait(index, other)
  }
  const placed = new Set<number>()
  const groupAt = new Map([...ownGroups].map((group) => [groups[group]?.[0] ?? 0, group]))
  const ready = [...ownGroups]
    .filter((group) => (remaining.get(group) ?? 0) === 0)
    .map((group) => groups[group]?.[0] ?? 0)
    .sort((a, b) => a - b)
  heapify(ready)
  for (let first = heapPop(ready); first !== undefined; first = heapPop(ready)) {
    const group = groupAt.get(first) ?? 0
    const members = groups[group] ?? []
    if (!replay.spend(members.length)) return undefined
    const undo: Array<[string, readonly string[] | undefined]> = []
    let blocked = false
    for (const target of members) {
      const column = columns[target]
      if (column === undefined || !replayed.has(target)) continue
      const change = changes.get(target)
      const cycle = change === undefined ? NO_CYCLE : replay.closedCycle(column, change)
      if (cycle === undefined) return undefined
      if (cycle.columns.length > 0) {
        const candidates = cycle.columns
          .filter((other) => other !== column)
          .flatMap((other) => changing.get(other) ?? [])
          .filter((j) => !placed.has(j) && groupOf[j] !== group)
          .sort((a, b) => a - b)
        if (!replay.spend(cycle.columns.length + candidates.length)) return undefined
        let breaker: number | undefined
        for (const j of candidates) {
          const after = changes.get(j) ?? new Set<string>()
          if (!(replay.reads(columns[j] ?? '') ?? []).some((read) => cycle.has(read) && !after.has(read))) continue
          const waits = waitsFor({ prerequisites, extra, dependents, groups, groupOf }, j, target, placed, replay)
          if (waits === undefined) return undefined
          if (!waits) {
            breaker = j
            break
          }
        }
        if (breaker === undefined) return undefined
        for (const [undone, reads] of undo.reverse()) replay.assign(undone, reads)
        if (replay.exhausted()) return undefined
        added.push([target, breaker])
        const list = extra.get(target)
        if (list === undefined) extra.set(target, [breaker])
        else list.push(breaker)
        wait(target, breaker)
        blocked = true
        break
      }
      undo.push([column, replay.reads(column)])
      if (statements[target]?.type === 'alter_table_drop_column') replay.assign(column, undefined)
      if (change !== undefined) replay.assign(column, change)
      if (replay.exhausted()) return undefined
    }
    if (blocked) continue
    for (const member of members) placed.add(member)
    for (const member of members) {
      for (const other of dependents.get(member) ?? []) {
        const waiting = groupOf[other] ?? 0
        const left = (remaining.get(waiting) ?? 0) - 1
        remaining.set(waiting, left)
        const firstOf = groups[waiting]?.[0] ?? 0
        if (left === 0) heapPush(ready, firstOf)
      }
    }
  }
  return added
}

interface WaitGraph {
  prerequisites: number[][]
  extra: ReadonlyMap<number, number[]>
  dependents: ReadonlyMap<number, number[]>
  groups: number[][]
  groupOf: number[]
}

/** Searches from both ends: many breakers can wait for one long chain that never reaches `target`. */
function waitsFor(
  graph: WaitGraph,
  from: number,
  target: number,
  placed: ReadonlySet<number>,
  replay: DefaultReplay
): boolean | undefined {
  const down = new Set([from])
  const up = new Set([target])
  const upGroups = new Set<number>()
  let downFront = [from]
  let upFront = [target]
  let widenDown = false
  while (downFront.length > 0 && upFront.length > 0) {
    widenDown = downFront.length === upFront.length ? !widenDown : downFront.length < upFront.length
    const front: number[] = []
    if (widenDown) {
      for (const index of downFront) {
        for (const list of [graph.prerequisites[index], graph.extra.get(index)]) {
          for (const other of list ?? []) {
            if (!replay.spend()) return undefined
            if (up.has(other)) return true
            if (placed.has(other) || down.has(other)) continue
            down.add(other)
            front.push(other)
          }
        }
      }
      downFront = front
    } else {
      for (const index of upFront) {
        const group = graph.groupOf[index] ?? 0
        const members = upGroups.has(group) ? [] : (graph.groups[group] ?? [])
        upGroups.add(group)
        for (const list of [members, graph.dependents.get(index)]) {
          for (const other of list ?? []) {
            if (!replay.spend()) return undefined
            if (down.has(other)) return true
            if (up.has(other)) continue
            up.add(other)
            front.push(other)
          }
        }
      }
      upFront = front
    }
  }
  return false
}

function connectedStatements(prerequisites: number[][]): number[] {
  const parent = prerequisites.map((_, index) => index)
  const find = (index: number): number => {
    let root = index
    while (parent[root] !== root) root = parent[root] ?? root
    for (let at = index; parent[at] !== root; ) {
      const next = parent[at] ?? root
      parent[at] = root
      at = next
    }
    return root
  }
  prerequisites.forEach((before, index) => {
    for (const other of before) {
      const a = find(index)
      const b = find(other)
      if (a !== b) parent[Math.max(a, b)] = Math.min(a, b)
    }
  })
  return parent.map((_, index) => find(index))
}

function statementTables(
  statements: MigrationOperation[],
  columns: ReadonlyArray<StatementColumn | undefined>,
  definitions: ColumnStatementDefinitions,
  renames: readonly ColumnRename[]
): Array<string | undefined> {
  const owners = new Map<string, string | undefined>()
  const own = (key: string, table: string) => owners.set(key, owners.has(key) && owners.get(key) !== table ? undefined : table)
  for (const def of [...definitions.previous, ...definitions.next]) {
    if (def.kind !== 'table') continue
    for (const kind of ['ttl', 'sample_by']) {
      own(`table:${def.database}.${def.name}:${kind}`, tableId(def.database, def.name))
    }
  }
  for (const rename of renames) own(columnRenameKey(rename), tableId(rename.database, rename.table))
  return statements.map((op, index) => columns[index]?.table ?? owners.get(op.key))
}

interface StatementColumn {
  id: string
  table: string
  before?: ColumnDefinition
  after?: ColumnDefinition
}

/** Keys of two tables can be the same (see `columnObjectId`); a statement that still fits both leaves them `ambiguous`. */
function statementColumns(
  statements: MigrationOperation[],
  definitions: ColumnStatementDefinitions
): { of: Array<StatementColumn | undefined>; ambiguous: Set<string> } {
  const keys = new Set(statements.map((op) => op.key))
  const byKey = new Map<string, StatementColumn | StatementColumn[]>()
  const record = (defs: SchemaDefinition[], side: 'before' | 'after') => {
    for (const def of defs) {
      if (def.kind !== 'table') continue
      const table = tableId(def.database, def.name)
      const prefix = columnKey({ database: def.database, table: def.name }, '')
      for (const column of def.columns) {
        const key = prefix + column.name
        if (!keys.has(key)) continue
        const id = `${table}\u0000${column.name}`
        const found = byKey.get(key)
        if (found === undefined) byKey.set(key, { id, table, [side]: column })
        else if (!Array.isArray(found) && found.id === id) found[side] = column
        else {
          const list = Array.isArray(found) ? found : [found]
          const same = list.find((entry) => entry.id === id)
          if (same !== undefined) same[side] = column
          else list.push({ id, table, [side]: column })
          byKey.set(key, list)
        }
      }
    }
  }
  record(definitions.previous, 'before')
  record(definitions.next, 'after')
  const ambiguous = new Set<string>()
  const of = statements.map((op) => {
    const type = op.type
    if (type !== 'alter_table_add_column' && type !== 'alter_table_modify_column' && type !== 'alter_table_drop_column') {
      return undefined
    }
    const found = byKey.get(op.key)
    if (found === undefined || !Array.isArray(found)) return found
    const matching = found.filter(({ before, after }) => {
      if (type === 'alter_table_add_column') return before === undefined && after !== undefined
      if (type === 'alter_table_drop_column') return before !== undefined && after === undefined
      return before !== undefined && after !== undefined && shapeKey(normalizeColumn(before)) !== shapeKey(normalizeColumn(after))
    })
    if (matching.length === 1) return matching[0]
    for (const entry of found) ambiguous.add(entry.table)
    return undefined
  })
  return { of, ambiguous }
}

function replayChanges(
  statements: MigrationOperation[],
  columns: ReadonlyArray<StatementColumn | undefined>,
  plain: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>
): Map<number, ReadonlySet<string>> {
  const changes = new Map<number, ReadonlySet<string>>()
  statements.forEach((op, index) => {
    const column = columns[index]
    if (column === undefined) return
    const first = columns[index - 1]?.id !== column.id
    const last = columns[index + 1]?.id !== column.id
    const isModify = op.type === 'alter_table_modify_column'
    const { before, after } = column
    const removed = before?.default !== undefined && after !== undefined && after.default === undefined && after.defaultKind !== 'EPHEMERAL'
    if (op.type === 'alter_table_add_column' || (isModify && last)) changes.set(index, plain.get(column.table)?.get(column.id) ?? new Set())
    else if (isModify && first && removed) changes.set(index, new Set())
  })
  return changes
}

interface DefaultReplay {
  reads: (column: string) => readonly string[] | undefined
  /** Has no columns when no cycle closes; undefined once the work has run out. */
  closedCycle: (column: string, reads: ReadonlySet<string>) => ClosedCycle | undefined
  assign: (column: string, reads: Iterable<string> | undefined) => void
  /** False once the work has run out. */
  spend: (units?: number) => boolean
  exhausted: () => boolean
  used: () => number
}

interface ClosedCycle {
  columns: readonly string[]
  has: (read: string) => boolean
}

const NO_CYCLE: ClosedCycle = { columns: [], has: () => false }

/** The state never holds a cycle, so a new read Y of column X closes one exactly when Y reaches X. */
function defaultReplay(
  initial: ReadonlyArray<[string, ReadonlySet<string>]>,
  budget: number,
  changed: ReadonlySet<string>
): DefaultReplay {
  const number = new Map<string, number>()
  const names: string[] = []
  const reads: Array<number[] | undefined> = []
  const readers: Array<Set<number>> = []
  const fixed: boolean[] = []
  const landing: number[] = []
  const down: number[] = []
  const up: number[] = []
  const seen: number[] = []
  const inside: number[] = []
  let epoch = 0
  let gather = 0
  let left = budget
  const of = (column: string): number => {
    const known = number.get(column)
    if (known !== undefined) return known
    const id = names.length
    number.set(column, id)
    names.push(column)
    reads.push(undefined)
    readers.push(new Set())
    fixed.push(!changed.has(column))
    landing.push(-1)
    down.push(0)
    up.push(0)
    seen.push(0)
    inside.push(0)
    return id
  }
  const assignNumbers = (column: number, next: number[] | undefined) => {
    const old = reads[column] ?? []
    left -= old.length
    for (const read of old) readers[read]?.delete(column)
    reads[column] = next
    for (const read of next ?? []) readers[read]?.add(column)
  }
  // Code point order within each set, so chkit-py numbers the columns alike.
  const numbered = (columns: Iterable<string>) => {
    const sorted = [...columns].sort(compareCodePoints)
    left -= sorted.length
    return sorted.map(of).sort((a, b) => a - b)
  }
  const assign = (column: string, next: Iterable<string> | undefined) => {
    const id = of(column)
    assignNumbers(id, next === undefined ? undefined : numbered(next))
  }
  for (const [column, columnReads] of initial) assign(column, columnReads)
  // The skipped columns' reads never change, so a landing stays valid. A cycle among them uses up the work.
  const land = (column: number): number => {
    const path: number[] = []
    let at = column
    for (;;) {
      const known = landing[at] ?? -1
      if (known >= 0) {
        at = known
        break
      }
      if (known === -2) {
        for (const link of path) landing[link] = -1
        left = -1
        return at
      }
      const next = reads[at]
      if (!fixed[at] || next?.length !== 1 || left < 0) {
        landing[at] = at
        break
      }
      path.push(at)
      landing[at] = -2
      left -= 1
      at = next[0] ?? at
    }
    for (const link of path) landing[link] = at
    return at
  }
  const reaches = (from: number, to: number): boolean | undefined => {
    epoch += 1
    down[from] = epoch
    up[to] = epoch
    let downFront = [from]
    let upFront = [to]
    let widenDown = false
    while (downFront.length > 0 && upFront.length > 0) {
      widenDown = downFront.length === upFront.length ? !widenDown : downFront.length < upFront.length
      const front: number[] = []
      if (widenDown) {
        for (const column of downFront) {
          for (const read of reads[column] ?? []) {
            left -= 1
            const reached = land(read)
            if (left < 0) return undefined
            if (up[reached] === epoch) return true
            if (down[reached] !== epoch) {
              down[reached] = epoch
              front.push(reached)
            }
          }
        }
        downFront = front
      } else {
        for (const column of upFront) {
          for (const reached of readers[column] ?? []) {
            left -= 1
            if (left < 0) return undefined
            if (down[reached] === epoch) return true
            if (up[reached] !== epoch) {
              up[reached] = epoch
              front.push(reached)
            }
          }
        }
        upFront = front
      }
    }
    return false
  }
  return {
    reads: (column) => {
      const id = number.get(column)
      const columnReads = id === undefined ? undefined : reads[id]
      left -= columnReads?.length ?? 0
      return columnReads?.map((read) => names[read] ?? '')
    },
    closedCycle: (column, next) => {
      const target = of(column)
      const current = new Set(reads[target] ?? [])
      left -= current.size
      const numberedNext = numbered(next)
      if (left < 0) return undefined
      gather += 1
      const mark = gather
      const columns: string[] = []
      for (const read of numberedNext) {
        if (current.has(read)) continue
        const hit = reaches(read, target)
        if (hit === undefined) return undefined
        if (!hit) continue
        if (columns.length === 0) {
          seen[target] = mark
          inside[target] = mark
          columns.push(column)
        }
        // Meeting a column marked `-mark` again means the old schema has a cycle, which ClickHouse refuses.
        const start = land(read)
        if (left < 0) return undefined
        if (seen[start] === mark) continue
        seen[start] = mark
        inside[start] = -mark
        const stack = [start]
        const position = [0]
        const onCycle = [false]
        for (let top = stack.length - 1; top >= 0; top = stack.length - 1) {
          const at = stack[top] ?? 0
          const list = reads[at] ?? []
          const index = position[top] ?? 0
          if (index < list.length) {
            position[top] = index + 1
            left -= 1
            const reached = land(list[index] ?? 0)
            if (left < 0) return undefined
            if (seen[reached] !== mark) {
              seen[reached] = mark
              inside[reached] = -mark
              stack.push(reached)
              position.push(0)
              onCycle.push(false)
            } else if (inside[reached] === mark) onCycle[top] = true
            else if (inside[reached] === -mark) {
              left = -1
              return undefined
            }
            continue
          }
          stack.pop()
          position.pop()
          inside[at] = 0
          if (!onCycle.pop()) continue
          inside[at] = mark
          columns.push(names[at] ?? '')
          if (top > 0) onCycle[top - 1] = true
        }
      }
      return {
        columns,
        has: (read) => {
          const id = number.get(read)
          return id !== undefined && inside[land(id)] === mark
        },
      }
    },
    assign,
    spend: (units = 1) => {
      left -= units
      return left >= 0
    },
    exhausted: () => left < 0,
    used: () => budget - Math.max(left, 0),
  }
}

function cycleCandidates(graphs: ReadonlyArray<ReadonlyMap<string, ReadonlySet<string>>>): Set<string> {
  const out = new Map<string, string[]>()
  const into = new Map<string, string[]>()
  for (const graph of graphs) {
    for (const [column, reads] of graph) {
      if (reads.size === 0) continue
      const list = out.get(column)
      if (list === undefined) out.set(column, [...reads])
      else list.push(...reads)
      for (const read of reads) {
        const readers = into.get(read)
        if (readers === undefined) into.set(read, [column])
        else readers.push(column)
      }
    }
  }
  const outDegree = new Map<string, number>()
  const inDegree = new Map<string, number>()
  const pending: string[] = []
  for (const column of new Set([...out.keys(), ...into.keys()])) {
    const reads = out.get(column)?.length ?? 0
    const readers = into.get(column)?.length ?? 0
    outDegree.set(column, reads)
    inDegree.set(column, readers)
    if (reads === 0 || readers === 0) pending.push(column)
  }
  const removed = new Set(pending)
  const lower = (degree: Map<string, number>, column: string) => {
    if (removed.has(column)) return
    const left = (degree.get(column) ?? 0) - 1
    degree.set(column, left)
    if (left > 0) return
    removed.add(column)
    pending.push(column)
  }
  for (let column = pending.pop(); column !== undefined; column = pending.pop()) {
    for (const read of out.get(column) ?? []) lower(inDegree, read)
    for (const reader of into.get(column) ?? []) lower(outDegree, reader)
  }
  return new Set([...outDegree.keys()].filter((column) => !removed.has(column)))
}
