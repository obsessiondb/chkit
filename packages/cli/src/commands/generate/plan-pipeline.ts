import type {
  ColumnRename,
  ColumnRenameSuggestion,
  MigrationOperation,
  MigrationPlan,
  RiskLevel,
  SchemaDefinition,
  TableDefinition,
} from '@chkit/core'
import {
  columnRenameKey,
  groupTypeChanges,
  planRenamedColumnChanges,
  renameChangedColumns,
  operationKeyComparator,
  isColumnStatement,
  orderColumnStatements,
  quoteIdentifier,
  database,
  toCreateSQL,
  renderQualifiedName,
  splitTopLevelComma,
  type ColumnStatementDefinitions,
} from '@chkit/core'

import { type ActiveRename, type ColumnRenameMapping, rejectCombinedRename } from './rename-mappings.js'

// Drops and object creates keep the order planDiff gave them, which is
// dependency-aware (#231); the classes this pipeline adds to sort by key.
const DROP_RANK = 0
const CREATE_RANK = 4

export function addsSortingColumn(op: MigrationOperation): boolean {
  return op.type === 'alter_table_add_column' && splitTopLevelComma(op.sql).some(action => action.startsWith('MODIFY ORDER BY ('))
}

/**
 * Replaces each selected (DROP, ADD) column pair with a RENAME COLUMN, then
 * orders the column statements again with the renames (#746, #758) and groups
 * the type changes:
 * `definitions` is the schema the plan was made from, after table and
 * dictionary renames, and the schema it reaches.
 */
export function applySelectedRenameSuggestions(
  plan: MigrationPlan,
  selectedSuggestions: ColumnRenameSuggestion[],
  definitions: ColumnStatementDefinitions
): MigrationPlan {
  if (selectedSuggestions.length === 0) return { ...plan, operations: groupTypeChanges(plan.operations, definitions) }

  const operationKeysToRemove = new Set<string>()
  const renameOperations: Array<{ rename: ColumnRename; operation: MigrationOperation }> = []

  for (const suggestion of selectedSuggestions) {
    operationKeysToRemove.add(suggestion.dropOperationKey)
    operationKeysToRemove.add(suggestion.addOperationKey)
    renameOperations.push({
      rename: suggestion,
      operation: { type: 'alter_table_rename_column', key: columnRenameKey(suggestion), risk: 'caution', sql: suggestion.confirmationSQL },
    })
  }

  // A grouped ADD also installs the sorting key. Replacing it with a rename
  // would silently lose MODIFY ORDER BY, and ClickHouse needs a new column.
  for (const op of plan.operations) {
    if (operationKeysToRemove.has(op.key) && addsSortingColumn(op)) {
      throw new Error(`Cannot rename a column into the new sorting key (${op.key}). To add it as a new column, remove its renamedFrom or --rename-column mapping.`)
    }
  }

  // A renamed column that also changes: its table runs the renames first, and
  // the rest is planned as if the columns already had their new names.
  const previous = renameChangedColumns(definitions, selectedSuggestions)
  const renamedFirst = previous.filter((def, index): def is TableDefinition => def.kind === 'table' && def !== definitions.previous[index])
  const runsFirst = (rename: ColumnRename) => renamedFirst.some((def) => def.database === rename.database && def.name === rename.table)
  const ordered = orderColumnStatements(
    mergeOperations(
      plan.operations.filter((operation) => !operationKeysToRemove.has(operation.key)),
      [
        ...renamedFirst.flatMap((def) => planRenamedColumnChanges(def, definitions.next, selectedSuggestions)),
        ...renameOperations.filter(({ rename }) => !runsFirst(rename)).map(({ operation }) => operation),
      ],
      definitions.next
    ),
    { previous, next: definitions.next },
    selectedSuggestions.filter((rename) => !runsFirst(rename))
  )
  for (const { rename, operation } of renameOperations.filter(({ rename }) => runsFirst(rename)).reverse()) {
    const alter = `ALTER TABLE ${renderQualifiedName(rename.database, rename.table)} `
    ordered.splice(ordered.findIndex((op) => isColumnStatement(op) && op.sql.startsWith(alter)), 0, operation)
  }
  const operations = groupTypeChanges(ordered, { previous, next: definitions.next })

  return {
    operations,
    riskSummary: summarizeRisk(operations),
    renameSuggestions: plan.renameSuggestions.filter(
      (suggestion) =>
        !selectedSuggestions.some(
          (selected) =>
            selected.database === suggestion.database &&
            selected.table === suggestion.table &&
            selected.from === suggestion.from &&
            selected.to === suggestion.to
        )
    ),
  }
}

function renameDatabaseOperations(
  plan: MigrationPlan,
  mappings: ActiveRename[],
  definitions: SchemaDefinition[]
): MigrationOperation[] {
  const extraOperations: MigrationOperation[] = []
  const declarations = new Map(definitions.filter((def) => def.kind === 'database').map((def) => [def.name, def]))
  const createDatabaseOps = new Set(
    plan.operations.filter((operation) => operation.type === 'create_database').map((operation) => operation.key)
  )

  for (const mapping of mappings) {
    if (mapping.oldDatabase === mapping.newDatabase) continue
    const name = mapping.newDatabase
    const key = `database:${name}`
    if (createDatabaseOps.has(key)) continue
    extraOperations.push({
      type: 'create_database',
      key,
      risk: 'safe',
      sql: toCreateSQL(declarations.get(name) ?? database({ name })),
    })
    createDatabaseOps.add(key)
  }
  return extraOperations
}

export function applyExplicitRenames(
  plan: MigrationPlan,
  mappings: ActiveRename[],
  definitions: SchemaDefinition[] = []
): MigrationPlan {
  if (mappings.length === 0) return plan

  // planDiff already compared the source at its new name. A CREATE here is a real replacement.
  const creates = new Set(plan.operations
    .filter(op => op.type === 'create_table' || op.type === 'create_dictionary')
    .map(op => op.key))
  const extraOperations = renameDatabaseOperations(plan, mappings, definitions)
  for (const mapping of mappings) {
    const { kind, newDatabase, newName, oldDatabase, oldName } = mapping
    const key = `${kind}:${newDatabase}.${newName}`
    if (mapping.selected && creates.has(key)) {
      const action = kind === 'table' ? 'a table rebuild' : 'a dictionary replacement'
      rejectCombinedRename(mapping, `the change requires ${action}`, 'make the structural change')
    }
    extraOperations.push({
      type: kind === 'table' ? 'alter_table_rename_table' : 'rename_dictionary',
      key: `${key}:rename_${kind}`,
      risk: 'caution',
      sql: `RENAME ${kind.toUpperCase()} IF EXISTS ${renderQualifiedName(oldDatabase, oldName)} TO ${renderQualifiedName(newDatabase, newName)};`,
    })
  }

  const operations = mergeOperations(plan.operations, extraOperations, definitions)
  return { ...plan, operations, riskSummary: summarizeRisk(operations) }
}

export function buildExplicitColumnRenameSuggestions(
  plan: MigrationPlan,
  mappings: ColumnRenameMapping[]
): ColumnRenameSuggestion[] {
  if (mappings.length === 0) return []
  const keysOf = (type: MigrationOperation['type']) => new Set(plan.operations.flatMap((op) => (op.type === type ? [op.key] : [])))
  const dropped = keysOf('alter_table_drop_column')
  const added = keysOf('alter_table_add_column')

  const suggestions: ColumnRenameSuggestion[] = []
  for (const mapping of mappings) {
    const dropOperationKey = `table:${mapping.database}.${mapping.table}:column:${mapping.from}`
    const addOperationKey = `table:${mapping.database}.${mapping.table}:column:${mapping.to}`
    if (!dropped.has(dropOperationKey) || !added.has(addOperationKey)) continue
    suggestions.push({
      kind: 'column',
      database: mapping.database,
      table: mapping.table,
      from: mapping.from,
      to: mapping.to,
      confidence: 'high',
      reason:
        mapping.source === 'cli'
          ? 'Explicitly confirmed by --rename-column mapping.'
          : 'Explicitly confirmed by schema metadata (renamedFrom).',
      dropOperationKey,
      addOperationKey,
      confirmationSQL: `ALTER TABLE ${renderQualifiedName(mapping.database, mapping.table)} RENAME COLUMN IF EXISTS ${quoteIdentifier(mapping.from)} TO ${quoteIdentifier(mapping.to)};`,
    })
  }

  return suggestions
}

/** Warns where a column is dropped although the schema says that it is renamed. */
export function ignoredColumnRenameWarnings(plan: MigrationPlan, mappings: ColumnRenameMapping[], previous: SchemaDefinition[]): string[] {
  const dropped = new Set(plan.operations.flatMap((op) => (op.type === 'alter_table_drop_column' ? [op.key] : [])))
  return mappings.flatMap(({ database, table, from, to }) => {
    const before = previous.find((def): def is TableDefinition => def.kind === 'table' && def.database === database && def.name === table)
    if (!dropped.has(`table:${database}.${table}:column:${from}`) || !before?.columns.some((column) => column.name === to)) return []
    return [`renamedFrom on ${database}.${table}.${to} is ignored because ${to} already exists. This migration drops ${from} and its data.`]
  })
}

export function assertCliColumnMappingsResolvable(
  cliMappings: ColumnRenameMapping[],
  plan: MigrationPlan,
  nextDefinitions: SchemaDefinition[]
): void {
  for (const mapping of cliMappings) {
    if (!tableExists(nextDefinitions, mapping.database, mapping.table)) {
      throw new Error(
        `--rename-column mapping "${mapping.database}.${mapping.table}.${mapping.from}=${mapping.to}" is invalid: target table is missing from current schema.`
      )
    }
    const hasDrop = plan.operations.some(
      (operation) =>
        operation.type === 'alter_table_drop_column' &&
        operation.key === `table:${mapping.database}.${mapping.table}:column:${mapping.from}`
    )
    const hasAdd = plan.operations.some(
      (operation) =>
        operation.type === 'alter_table_add_column' &&
        operation.key === `table:${mapping.database}.${mapping.table}:column:${mapping.to}`
    )
    if (hasDrop && hasAdd) continue
    throw new Error(
      `--rename-column mapping "${mapping.database}.${mapping.table}.${mapping.from}=${mapping.to}" is invalid: planner did not find both matching drop and add operations.`
    )
  }
}

/**
 * Combines the planner's operations (minus the ones a rename replaces) with the
 * rename/create_database operations added here. Drops and object creates keep
 * the planner's order, which is dependency-aware (#231); the classes this
 * pipeline adds to are ordered by key, after the drops of skip indexes,
 * constraints and projections as in planDiff (#747), and operations that
 * share a key keep the planner's order, so a column's `REMOVE DEFAULT` still
 * runs before its `MODIFY COLUMN`. The planner's column statements fill their
 * key-order positions in the planner's order, which is dependency-aware (#681,
 * #745); `applySelectedRenameSuggestions` orders them again with its renames.
 */
function mergeOperations(
  kept: MigrationOperation[],
  added: MigrationOperation[],
  definitions: SchemaDefinition[]
): MigrationOperation[] {
  const compareKeys = operationKeyComparator(definitions)
  const planned = kept.filter(isColumnStatement)
  const isPlanned = (operation: MigrationOperation) => isColumnStatement(operation) && !added.includes(operation)
  const merged = [...kept, ...added]
  let next = 0
  return merged
    .map((operation, index) => ({ operation, index }))
    .sort((a, b) => {
      const rank = rankOperation(a.operation)
      const rankOrder = rank - rankOperation(b.operation)
      if (rankOrder !== 0) return rankOrder
      if (rank === DROP_RANK || rank === CREATE_RANK) return a.index - b.index
      return compareKeys(a.operation, b.operation) || a.index - b.index
    })
    .map(({ operation }) => (isPlanned(operation) ? (planned[next++] ?? operation) : operation))
}

function rankOperation(op: MigrationOperation): number {
  if (op.type.startsWith('drop_')) return DROP_RANK
  if (op.type === 'create_database') return 1
  if (op.type === 'alter_table_rename_table' || op.type === 'rename_dictionary') return 2
  if (op.type.startsWith('alter_')) return 3
  return CREATE_RANK
}

function summarizeRisk(operations: MigrationOperation[]): Record<RiskLevel, number> {
  const riskSummary: Record<RiskLevel, number> = { safe: 0, caution: 0, danger: 0 }
  for (const operation of operations) {
    riskSummary[operation.risk] = (riskSummary[operation.risk] ?? 0) + 1
  }
  return riskSummary
}

function tableExists(definitions: SchemaDefinition[], database: string, name: string): boolean {
  return definitions.some(
    (definition) => definition.kind === 'table' && definition.database === database && definition.name === name
  )
}
