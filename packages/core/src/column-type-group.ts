import type { ColumnStatementDefinitions } from './column-cycle-repair.js'
import { renderDefault } from './column-default.js'
import { statementObjectIds } from './column-order.js'
import { columnObjectId, columnStatementReads, longestColumnPrefix, notColumnNames } from './column-reads.js'
import { normalizeColumn } from './column-shape.js'
import { EXPRESSION_KEYWORDS, LITERAL_WORDS, SPECIAL_ARGUMENT_FUNCTIONS } from './expression-keywords.js'
import { quoteIdentifier, renderQualifiedName } from './identifier.js'
import type { ColumnDefinition, MigrationOperation, TableDefinition } from './model.js'
import {
  columnTypeFingerprint,
  renderAlterAddColumn,
  renderAlterModifyColumn,
  renderAlterRemoveColumnExpression,
  renderColumnType,
} from './sql.js'
import { identifierName, isTrivia, tokenizeSQL, type SQLToken } from './sql-lexer.js'
import { stringLiteral } from './sql-literal.js'

/**
 * Merges the statements from a column's type change to a changed expression
 * that reads it into one ALTER, where no order of the two may work (#927): the
 * old expression may reject the new type, and the new expression the old type.
 * The statements already ran one after the other, so a merge skips states of
 * the table and, but for a DROP or an ADD that has to go first, adds none.
 *
 * The other statements stay after it, for their risk and propagation wait.
 * They set the exact expressions, and each can run again if it could before.
 */
export function groupTypeChanges(operations: MigrationOperation[], definitions: ColumnStatementDefinitions): MigrationOperation[] {
  const previous = new Map(definitions.previous.flatMap((def) => (def.kind === 'table' ? [[renderQualifiedName(def.database, def.name), def]] : [])))
  const tables = definitions.next.flatMap((def): TypeChangeTable[] => {
    const old = def.kind === 'table' ? previous.get(renderQualifiedName(def.database, def.name)) : undefined
    if (def.kind !== 'table' || !old) return []
    const columns = columnsById(def)
    const oldColumns = columnsById(old)
    const types = [...columns].flatMap(([id, column]) => {
      const before = oldColumns.get(id)
      return before && columnTypeFingerprint(before) !== columnTypeFingerprint(column) ? [id] : []
    })
    return types.length > 0 ? [{ def, types, columns, oldColumns, reads: columnStatementReads([def]), oldReads: columnStatementReads([old]) }] : []
  })
  if (tables.length === 0) return operations
  const ids = statementObjectIds(operations, definitions, [])
  const result = [...operations]
  for (const table of tables) {
    const alter = `ALTER TABLE ${renderQualifiedName(table.def.database, table.def.name)} `
    // The old definition has the new name of a column whose rename runs first (`renameChangedColumns`).
    const renamed = [...table.oldColumns.values()].map(({ name }) => ` TO ${quoteIdentifier(name)};`)
    if (operations.some((op) => op.type === 'alter_table_rename_column' && op.sql.startsWith(alter) && !renamed.some((to) => op.sql.endsWith(to)))) continue
    const statements = operations.map((op, index) => tableStatement(op, ids[index] ?? '', table))
    for (const [first, last] of conflictingRuns(statements, table)) {
      result.splice(first, last - first + 1, ...mergeStatements(statements.slice(first, last + 1), table, alter))
    }
  }
  return result
}

interface TypeChangeTable {
  def: TableDefinition
  /** The columns whose type changes. */
  types: string[]
  columns: ReadonlyMap<string, ColumnDefinition>
  oldColumns: ReadonlyMap<string, ColumnDefinition>
  reads: ReturnType<typeof columnStatementReads>
  oldReads: ReturnType<typeof columnStatementReads>
}

interface Statement {
  op: MigrationOperation
  id: string
  /** `set` is a MODIFY of the whole definition, `remove` takes the expression away before it, and `clause` removes its codec or changes its comment. */
  kind: 'add' | 'drop' | 'set' | 'remove' | 'clause' | 'other'
}

function columnsById(def: TableDefinition): Map<string, ColumnDefinition> {
  return new Map(def.columns.map((column) => [columnObjectId(def.database, def.name, column.name), column]))
}

function tableStatement(op: MigrationOperation, id: string, { def, columns, oldColumns }: TypeChangeTable): Statement {
  const column = columns.get(id)
  const kind = (): Statement['kind'] => {
    if (op.type === 'alter_table_drop_column' && oldColumns.has(id)) return 'drop'
    if (!column) return 'other'
    // Not the ADD that also extends the sorting key.
    if (op.type === 'alter_table_add_column' && op.sql === renderAlterAddColumn(def, column)) return 'add'
    if (op.type !== 'alter_table_modify_column') return 'other'
    if (op.sql === renderAlterModifyColumn(def, column)) return 'set'
    return / REMOVE (DEFAULT|MATERIALIZED);$/.test(op.sql) ? 'remove' : 'clause'
  }
  return { op, id, kind: kind() }
}

/** The runs of statements in which an old or a new expression may meet a type it doesn't take. */
function conflictingRuns(statements: Statement[], { types, columns, oldColumns, reads, oldReads }: TypeChangeTable): Array<[first: number, last: number]> {
  const sets = new Map(statements.flatMap(({ id, kind }, index) => (kind === 'set' ? [[id, index]] : [])))
  const removals = new Map(statements.flatMap(({ id, kind }, index) => (kind === 'remove' ? [[id, index]] : [])))
  // A removed expression stays with its column's type change.
  const spans = [...removals].map(([id, index]) => ({ first: index, last: sets.get(id) ?? index, conflict: false }))
  for (const [id, index] of new Map([...sets, ...removals])) {
    const [column, old] = [columns.get(id), oldColumns.get(id)]
    if (!column || !old || (normalizeColumn(old).default === normalizeColumn(column).default && old.ttl === column.ttl)) continue
    for (const type of types) {
      const change = sets.get(type)
      if (change === undefined) continue
      const [before, after] = [oldReads.get(id)?.has(type), reads.get(id)?.has(type)]
      if ((before && (after || change < index)) || (after && index < change)) {
        spans.push({ first: Math.min(index, change), last: Math.max(index, change), conflict: true })
      }
    }
  }
  const runs: typeof spans = []
  for (const span of spans.sort((a, b) => a.first - b.first)) {
    const run = runs.at(-1)
    if (run && span.first <= run.last) {
      run.last = Math.max(run.last, span.last)
      run.conflict ||= span.conflict
    } else runs.push(span)
  }
  return runs.flatMap(({ first, last, conflict }) => (conflict ? [[first, last]] : []))
}

/** The statements with the run's changes in one ALTER, or unchanged when they can't be. */
function mergeStatements(run: Statement[], table: TypeChangeTable, alter: string): MigrationOperation[] {
  const { def, types, columns, oldColumns, reads, oldReads } = table
  const unchanged = run.map(({ op }) => op)
  const removed = new Set(run.flatMap(({ id, kind }) => (kind === 'remove' ? [id] : [])))
  // ClickHouse checks a reader against the old type of a column without an expression, and
  // 26.8 to 26.10 of any column. It also puts a constant expression into the reader, where
  // its value can fail.
  const casts = new Set(run.flatMap(({ id, kind }) => {
    const column = columns.get(id)
    if (!column) return []
    if (kind === 'set' && types.includes(id)) return [column]
    if (reads.get(id)?.size || removed.has(id)) return []
    return kind === 'add' || (kind === 'set' && (column.default !== undefined || column.defaultKind === 'EPHEMERAL')) ? [column] : []
  }))
  // An ADD that no merged expression reads can stay where it is.
  const needed = new Set<string>()
  for (const { id, kind } of [...run].reverse()) {
    if (kind !== 'add' || needed.has(id)) for (const other of reads.get(id) ?? []) needed.add(other)
  }
  const commands: string[] = []
  const front: MigrationOperation[] = []
  const rest: MigrationOperation[] = []
  const merged: string[] = []
  let carrier: number | undefined
  for (const { op, id, kind } of run) {
    const [column, old] = [columns.get(id), oldColumns.get(id)]
    // A codec has to go before the type it may not take.
    if (kind === 'clause') {
      front.push(op)
      continue
    }
    if (kind === 'drop' && old) {
      // ClickHouse refuses to drop a column in the ALTER that changes its last reader.
      if (!merged.some((other) => oldReads.get(other)?.has(id))) {
        front.push(op)
        continue
      }
      if (run.some((other) => oldReads.get(id)?.has(other.id))) {
        const unread = withImplicitDefault(old)
        if (!unread) return unchanged
        commands.push(renderAlterModifyColumn(def, unread).replace(' MODIFY COLUMN ', ' MODIFY COLUMN IF EXISTS '))
      }
    } else if (!column || kind === 'other') return unchanged
    else if (kind === 'remove') {
      const implicit = withImplicitDefault({ ...column, defaultKind: 'DEFAULT' })
      if (!implicit) return unchanged
      commands.push(renderAlterModifyColumn(def, implicit))
      rest.push({ ...op, sql: renderAlterRemoveColumnExpression(def, column, implicit) ?? op.sql })
      merged.push(id)
      continue
    } else if (kind !== 'add' || needed.has(id)) {
      const read = [...columns].flatMap(([other, definition]) => (reads.get(id)?.has(other) ? [definition] : []))
      if (read.some((other) => casts.has(other) && mayRefuseCast(oldColumns.get(columnObjectId(def.database, def.name, other.name)), other))) return unchanged
      const cast = read.some((other) => casts.has(other)) ? withCasts(column, read, casts) : column
      if (!cast) return unchanged
      if (kind === 'add') {
        // ClickHouse converts a NULL to the default, which can't read a column that the same ALTER adds.
        if (run.some((other) => reads.get(other.id)?.has(id) && losesNull(oldColumns.get(other.id), columns.get(other.id)))) {
          if (merged.some((other) => reads.get(id)?.has(other))) return unchanged
          front.push(op)
          casts.delete(column)
          continue
        }
        // ClickHouse skips the ADD of `k` while `k.x` exists, and drops `k.x` with `k`.
        const dropped = merged.filter((other) => !columns.has(other)).map((other) => oldColumns.get(other)?.name ?? '')
        if (dropped.some((name) => name.startsWith(`${column.name}.`) || column.name.startsWith(`${name}.`))) return unchanged
        commands.push(renderAlterAddColumn(def, cast))
        if (cast !== column) {
          rest.push({ ...op, sql: `${op.sql.slice(0, -1)}, ${renderAlterModifyColumn(def, column).slice(alter.length)}` })
          merged.push(id)
          continue
        }
      } else {
        if (!removed.has(id)) commands.push(renderAlterModifyColumn(def, cast))
        if (cast === column) carrier ??= rest.length
      }
    }
    rest.push(op)
    merged.push(id)
  }
  const [carried] = carrier === undefined ? [] : rest.splice(carrier, 1)
  if (!carried) {
    // Every statement needs a cast. An ADD that reads nothing can run first, and its readers then need none.
    const adds = run.filter(({ id, kind }) => kind === 'add' && !reads.get(id)?.size)
    if (adds.length === 0 || run.some(({ kind }) => kind === 'drop')) return unchanged
    const others = mergeStatements(run.filter((statement) => !adds.includes(statement)), table, alter)
    return others.every((op) => unchanged.includes(op)) ? unchanged : [...adds.map(({ op }) => op), ...others]
  }
  return [...front, { ...carried, sql: `${alter}${commands.map((sql) => sql.slice(alter.length, -1)).join(', ')};` }, ...rest]
}

const SCALAR_TYPE = /^(LowCardinality\()?(Nullable\()?(String|Bool|U?Int\d+|Float\d+|Date(32)?|DateTime(\('[^']*'\))?|UUID|IPv[46])\)*$/
const STRING_TYPE = /^(LowCardinality\()?(Nullable\()?String\b/
const MAP_TYPE = /^(SimpleAggregateFunction\(\w+, *)?Map\(/
const NUMBER_OR_TIME_TYPE = /^(LowCardinality\()?(Nullable\()?(Bool|U?Int(8|16|32|64)|Float\d+|Date(32|Time|Time64)?|Decimal)\b/

/**
 * ClickHouse can change a column it doesn't store to a type the old one can't
 * be cast to. Every type has a cast to a scalar, a string to all but a Map,
 * and a number or a time to DateTime64 and Decimal.
 */
function mayRefuseCast(old: ColumnDefinition | undefined, column: ColumnDefinition): boolean {
  if (!old || ![old, column].some(({ defaultKind }) => defaultKind === 'ALIAS' || defaultKind === 'EPHEMERAL')) return false
  const [from, to] = [renderColumnType(old), renderColumnType(column)]
  return columnTypeFingerprint(old) !== columnTypeFingerprint(column)
    && !SCALAR_TYPE.test(to)
    && !(STRING_TYPE.test(from) && !MAP_TYPE.test(to))
    && !(NUMBER_OR_TIME_TYPE.test(from) && /^(Nullable\()?(DateTime64|Decimal)\b/.test(to))
}

function losesNull(old: ColumnDefinition | undefined, column: ColumnDefinition | undefined): boolean {
  const nullable = (other: ColumnDefinition) => /^(LowCardinality\()?Nullable\(/.test(renderColumnType(other))
  return old !== undefined && column !== undefined && nullable(old) && !nullable(column)
}

/** The types whose parts getSubcolumn() reads as `a.b` does. */
const SUBCOLUMN_TYPE = /^(Array|Dynamic|JSON|Map|Nested|Nullable|Tuple|Variant)\b/

/** Undefined for a type without a default value in some releases. */
function withImplicitDefault(column: ColumnDefinition): ColumnDefinition | undefined {
  const type = renderColumnType(column)
  if (/^Nested\b|\bAggregateFunction\b/.test(type)) return undefined
  return { ...column, default: { expression: `materialize(defaultValueOfTypeName(${stringLiteral(type)}))` } }
}

/** Whether the name at `start` to `end` can only be a column, so a cast can take its place. */
function isColumnRead(tokens: SQLToken[], start: number, end: number, columns: ReadonlyMap<string, unknown>): boolean {
  const [caller, before, token, after] = [tokens[start - 2]?.text ?? '', tokens[start - 1], tokens[start], tokens[end + 1]]
  const keyword = (other: SQLToken | undefined) => other?.kind === 'identifier' && EXPRESSION_KEYWORDS.has(other.text.toLowerCase())
  if (keyword(token) || after?.kind === 'string' || (before?.text === '(' && SPECIAL_ARGUMENT_FUNCTIONS.has(caller.toLowerCase()))) return false
  if (before === undefined) return true
  if (before.kind === 'punctuation') return ![')', ']', '}'].includes(before.text)
  return keyword(before) && !columns.has(before.text)
}

/**
 * Casts the reads of changed columns to their new types and keeps the rest of
 * the expression. Undefined when a name may be an alias, a keyword or a unit
 * instead, or for a part of a column that is more than names and then indexes,
 * such as the `a.b[]`, `a.b.:UInt64` and `a.^b` of a JSON column.
 */
function withCasts(column: ColumnDefinition, read: ColumnDefinition[], casts: ReadonlySet<ColumnDefinition>): ColumnDefinition | undefined {
  const expression = column.default === undefined ? '' : renderDefault(column.default)
  const columns = new Map(read.map((other) => [other.name, other]))
  const tokens = tokenizeSQL(expression).filter((token) => !isTrivia(token))
  const skipped = notColumnNames(tokens)
  // An index such as `.1` stays after the cast: a named tuple has no subcolumn `1`.
  const isIndex = (i: number) => tokens[i]?.text === '.' && tokens[i + 1]?.kind === 'number'
  let path: string[] = []
  let start = 0
  let result = ''
  let copied = 0
  for (const [i, token] of tokens.entries()) {
    if (token.text === '.') continue
    const name = identifierName(token)
    const named = columns.get(name ?? '')
    if (named && casts.has(named) && !skipped.has(i) && tokens[i - 1]?.text.toUpperCase() === 'AS') return undefined
    if (tokens[i - 1]?.text === '.') {
      // A part of another expression, as in `f(x).a`, or of what an index gives.
      if (token.kind === 'number') path = []
      if (path.length === 0) continue
      path.push(name ?? '')
    }
    else [path, start] = [name === undefined ? [] : [name], i]
    if (path.length === 0 || skipped.has(start) || skipped.has(i) || (tokens[i + 1]?.text === '.' && !isIndex(i + 1)) || (path.length === 1 && tokens[i + 1]?.text === '(')) continue
    const other = columns.get(longestColumnPrefix(path, columns) ?? '')
    if (!other && path.length > 1) return undefined
    // A bare `true` is the literal, whatever the columns.
    if (!other || !casts.has(other) || (token.kind === 'identifier' && path.length === 1 && LITERAL_WORDS.has(token.text.toLowerCase()))) continue
    const subcolumn = path.join('.').slice(other.name.length + 1)
    // The unit in `INTERVAL 1 hour` or `INTERVAL CASE … END hour`.
    if (!subcolumn && /^(\d+|end)$/i.test(tokens[start - 1]?.text ?? '')) continue
    let next = i + 1
    while (isIndex(next)) next += 2
    const type = renderColumnType(other)
    if (path.includes('') || tokens[next]?.text === '.' || (tokens[next]?.text === '[' && tokens[next + 1]?.text === ']')) return undefined
    if (((subcolumn || next > i + 1) && !SUBCOLUMN_TYPE.test(type)) || !isColumnRead(tokens, start, i, columns)) return undefined
    const cast = `materialize(CAST(${quoteIdentifier(other.name)}, ${stringLiteral(type)}))`
    result += expression.slice(copied, tokens[start]?.start) + (subcolumn ? `getSubcolumn(${cast}, ${stringLiteral(subcolumn)})` : cast)
    copied = token.end
  }
  return copied === 0 ? column : { ...column, default: { expression: result + expression.slice(copied) } }
}
