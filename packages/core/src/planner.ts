import { type CanonicalizeOptions, canonicalizeDefinitions, definitionKey } from './canonical.js'
import { VIEW_REPLACEMENT_WARNING } from './view-replacement.js'
import { viewSecurityChanged } from './view-security.js'
import { compareCodePoints } from './order.js'
import { diffByName, diffClauses, diffSettings, type NamedDiffChange } from './diff-primitives.js'
import type {
  ColumnDefinition,
  ColumnRenameSuggestion,
  DictionaryDefinition,
  MaterializedViewDefinition,
  MaterializedViewRefresh,
  MigrationOperation,
  MigrationPlan,
  RiskLevel,
  SchemaDefinition,
  SkipIndexDefinition,
  TableConstraintDefinition,
  TableDefinition,
  ValidationIssue,
} from './model.js'
import {
  columnTypeFingerprint,
  renderAlterAddColumn,
  renderAlterAddConstraint,
  renderAlterAddIndex,
  renderAlterAddProjection,
  renderAlterCommentColumn,
  renderAlterDropColumn,
  renderAlterDropConstraint,
  renderAlterDropIndex,
  renderAlterDropProjection,
  renderAlterModifyColumn,
  renderAlterModifyComment,
  renderAlterModifyQuery,
  renderAlterModifyRefresh,
  renderAlterModifySetting,
  renderAlterModifySampleBy,
  renderKeyClauseColumns,
  renderAlterModifyTTL,
  renderAlterRemoveCodec,
  renderAlterRemoveColumnComment,
  renderAlterRemoveColumnExpression,
  renderAlterRemoveColumnTTL,
  renderAlterResetSetting,
  renderDictionarySQL,
  keyFingerprint,
  toCreateSQL,
} from './sql.js'
import type { ColumnStatementDefinitions } from './column-cycle-repair.js'
import { isColumnStatement, orderColumnStatements } from './column-order.js'
import { changedColumns } from './column-rename.js'
import { groupTypeChanges } from './column-type-group.js'
import { normalizeColumn, shapeKey } from './column-shape.js'
import { constraintExpression, constraintKind } from './constraint.js'
import { isIndexProjection } from './projection.js'
import { plannedSamplingFingerprint } from './sampling-key.js'
import { readonlySettingsFingerprint } from './table-settings.js'
import { sqlExpressionFingerprint } from './sql-normalizer.js'
import { textIndexFingerprint } from './text-index.js'
import { assertSnapshotSettingKeys, assertValidDefinitions, dictionarySourceIsHidden, validateQuotedWhitespaceChanges } from './validate.js'
import { quoteIdentifier, renderQualifiedName } from './identifier.js'
import { ChxValidationError, database } from './model.js'
import { type ColumnRename, dottedNames, ttlCycleColumns } from './column-reads.js'
import { keyClauseFingerprint, samePartitionBy, sameStoredSQL, splitTopLevelComma } from './key-clause.js'
import { findTopLevelSQLPattern, stripAllWrappingParens } from './sql-scan.js'
import { identifierName, tokenizeSQL } from './sql-lexer.js'
import { engineName, isDistributedEngine } from './engine.js'
import { isKafkaEngine, kafkaSettingFingerprint } from './kafka.js'
import {
  buildDependencyGraph,
  hasUnqualifiedReference,
  isIndirectLoadEngine,
  invertDependencyGraph,
  orderByDependencies,
  type DependencyGraph,
} from './object-dependencies.js'

function createMap(definitions: SchemaDefinition[]): Map<string, SchemaDefinition> {
  return new Map(definitions.map((def) => [definitionKey(def), def]))
}

type DatabaseObject = Exclude<SchemaDefinition, { kind: 'database' }>

function pushDropOperation(
  operations: MigrationOperation[],
  def: DatabaseObject,
  risk: RiskLevel = 'danger'
): void {
  if (def.kind === 'table') {
    operations.push( {
      type: 'drop_table',
      key: definitionKey(def),
      risk,
      sql: `DROP TABLE IF EXISTS ${renderQualifiedName(def.database, def.name)}${isKafkaEngine(def.engine) ? ' SYNC' : ''};`,
    })
    return
  }
  if (def.kind === 'view') {
    operations.push( {
      type: 'drop_view',
      key: definitionKey(def),
      risk,
      sql: `DROP VIEW IF EXISTS ${renderQualifiedName(def.database, def.name)};`,
    })
    return
  }
  if (def.kind === 'dictionary') {
    operations.push( {
      type: 'drop_dictionary',
      key: definitionKey(def),
      risk,
      sql: `DROP DICTIONARY IF EXISTS ${renderQualifiedName(def.database, def.name)};`,
    })
    return
  }
  operations.push( {
    type: 'drop_materialized_view',
    key: definitionKey(def),
    risk,
    sql: `DROP TABLE IF EXISTS ${renderQualifiedName(def.database, def.name)} SYNC;`,
  })
}

function pushCreateOperation(
  operations: MigrationOperation[],
  def: DatabaseObject,
  risk: RiskLevel = 'safe'
): void {
  if (def.kind === 'table') {
    operations.push( {
      type: 'create_table',
      key: definitionKey(def),
      risk,
      sql: toCreateSQL(def),
      ...(def.as ? {
        warning: `${def.database}.${def.name} loads rows once with CREATE TABLE AS SELECT.`,
      } : {}),
    })
    return
  }
  if (def.kind === 'view') {
    operations.push( {
      type: 'create_view',
      key: definitionKey(def),
      risk: def.createMode === 'orReplace' ? 'caution' : risk,
      ...(def.createMode === 'orReplace' ? { warning: VIEW_REPLACEMENT_WARNING } : {}),
      sql: toCreateSQL(def),
    })
    return
  }
  if (def.kind === 'dictionary') {
    operations.push( {
      type: 'create_dictionary',
      key: definitionKey(def),
      risk,
      sql: toCreateSQL(def),
    })
    return
  }
  operations.push( {
    type: 'create_materialized_view',
    key: definitionKey(def),
    risk,
    sql: toCreateSQL(def),
  })
}

// ClickHouse accepts a new sorting column only in the ALTER that adds it.
// Engines that merge rows by sorting key would also change their grouping.
function sortingKeyAddition(oldDef: TableDefinition, newDef: TableDefinition): ColumnDefinition | undefined {
  if (!['MergeTree', 'ReplicatedMergeTree', 'SharedMergeTree'].includes(engineName(newDef.engine))) return
  if (!oldDef.orderBy.length || newDef.orderBy.length < 2) return

  const oldColumns = new Map(oldDef.columns.map(column => [column.name, column]))
  const next = new Map(newDef.columns.map(column => [column.name, column]))
  const suffix = keyFingerprint(newDef, newDef.orderBy.slice(-1))
  const added = newDef.columns.find(column =>
    !oldColumns.has(column.name) && keyClauseFingerprint(quoteIdentifier(column.name)) === suffix
  )
  if (!added || added.defaultKind || added.default !== undefined) return
  if (added.nullable || tokenizeSQL(added.type).some(token => ['Nullable', 'Nested'].includes(identifierName(token) ?? ''))) return

  const names = new Set([...oldColumns.keys(), ...next.keys()])
  const prefix = renderKeyClauseColumns(oldDef.orderBy, new Set(oldColumns.keys()))
  // Older snapshots split array literals across several entries.
  const prefixLength = splitTopLevelComma(prefix).length
  if (newDef.orderBy.length <= prefixLength) return
  // MODIFY ORDER BY cannot parse directions. A single tuple becomes a
  // nested key when another item follows it.
  if (findTopLevelSQLPattern(prefix, /^(?:asc|desc)(?:ending)?\s*(?:,|$)/i)) return
  if (prefixLength === 1) {
    const part = stripAllWrappingParens(prefix)
    if (splitTopLevelComma(part).length > 1 || /^tuple\s*\(/i.test(part)) return
  }
  for (const name of dottedNames(prefix, names)) {
    const before = oldColumns.get(name)
    const after = next.get(name)
    if (!before || !after || columnTypeFingerprint(before) !== columnTypeFingerprint(after)) return
  }
  return added
}

function requiresTableRecreate(oldDef: TableDefinition, newDef: TableDefinition, addition?: ColumnDefinition): boolean {
  if (!samePartitionBy(oldDef.partitionBy, newDef.partitionBy)) return true
  return diffClauses([
    { oldValue: oldDef.engine, newValue: newDef.engine },
    {
      oldValue: keyFingerprint(oldDef, oldDef.primaryKey),
      newValue: keyFingerprint(newDef, newDef.primaryKey),
    },
    {
      oldValue: keyFingerprint(oldDef, oldDef.orderBy),
      newValue: keyFingerprint(newDef, addition ? newDef.orderBy.slice(0, -1) : newDef.orderBy),
    },
    {
      oldValue: keyFingerprint(oldDef, oldDef.uniqueKey, 'stored'),
      newValue: keyFingerprint(newDef, newDef.uniqueKey, 'stored'),
    },
    // ClickHouse refuses to change or reset these on an existing table (#466).
    {
      oldValue: readonlySettingsFingerprint(oldDef.settings),
      newValue: readonlySettingsFingerprint(newDef.settings),
    },
  ])
}

/**
 * A Distributed table stores no rows, and DROP sends the inserts it still
 * queues to the shards (flush_on_detach, on by default), so recreating one to
 * change its engine arguments loses no data. Every other table loses its rows.
 */
function recreateDropRisk(oldDef: TableDefinition): RiskLevel {
  if (!isDistributedEngine(oldDef.engine)) return 'danger'
  const flushOnDetach = oldDef.settings?.flush_on_detach
  const disabled = flushOnDetach !== undefined && ['0', 'false'].includes(String(flushOnDetach).trim().toLowerCase())
  return disabled ? 'danger' : 'caution'
}

interface TableDiffResult {
  operations: MigrationOperation[]
  renameSuggestions: ColumnRenameSuggestion[]
}

function isCommentOnlyChange(oldCol: ColumnDefinition, newCol: ColumnDefinition): boolean {
  const { comment: _oldComment, ...oldRest } = normalizeColumn(oldCol)
  const { comment: _newComment, ...newRest } = normalizeColumn(newCol)
  return shapeKey(oldRest) === shapeKey(newRest)
}

/**
 * A comment change on a table, view, materialized view or dictionary is an
 * ALTER of the object in place: recreating a materialized view would lose the
 * rows its source receives in between.
 */
function diffComment(oldDef: DatabaseObject, newDef: DatabaseObject): MigrationOperation[] {
  if (oldDef.comment === newDef.comment) return []
  return [
    {
      type: 'alter_table_modify_comment',
      key: `${definitionKey(newDef)}:comment`,
      risk: 'safe',
      sql: renderAlterModifyComment(newDef),
    },
  ]
}

function renderRenameColumnSuggestionSQL(table: TableDefinition, from: string, to: string): string {
  // IF EXISTS makes the rename idempotent: once it has run (the `from` column is
  // gone), a replay after a partial migration failure is a safe no-op rather
  // than an "unknown identifier" brick. ClickHouse supports the clause.
  return `ALTER TABLE ${renderQualifiedName(table.database, table.name)} RENAME COLUMN IF EXISTS ${quoteIdentifier(from)} TO ${quoteIdentifier(to)};`
}

function inferColumnRenameSuggestions(
  table: TableDefinition,
  addedColumns: ColumnDefinition[],
  droppedColumns: ColumnDefinition[]
): ColumnRenameSuggestion[] {
  if (addedColumns.length === 0 || droppedColumns.length === 0) return []

  const addedBySignature = new Map<string, ColumnDefinition[]>()
  for (const column of addedColumns) {
    const signature = shapeKey(normalizeColumn(column))
    const existing = addedBySignature.get(signature) ?? []
    existing.push(column)
    addedBySignature.set(signature, existing)
  }

  const suggestions: ColumnRenameSuggestion[] = []
  for (const oldColumn of droppedColumns) {
    const signature = shapeKey(normalizeColumn(oldColumn))
    const candidates = addedBySignature.get(signature)
    if (!candidates || candidates.length !== 1) continue
    const [candidate] = candidates
    if (!candidate) continue
    addedBySignature.delete(signature)

    suggestions.push({
      kind: 'column',
      database: table.database,
      table: table.name,
      from: oldColumn.name,
      to: candidate.name,
      confidence: 'high',
      reason:
        'Dropped and added columns have an identical non-name definition (type, nullability, default, comment).',
      dropOperationKey: `table:${table.database}.${table.name}:column:${oldColumn.name}`,
      addOperationKey: `table:${table.database}.${table.name}:column:${candidate.name}`,
      confirmationSQL: renderRenameColumnSuggestionSQL(table, oldColumn.name, candidate.name),
    })
  }

  return suggestions.sort((a, b) => {
    const tableOrder = compareCodePoints(`${a.database}.${a.table}`, `${b.database}.${b.table}`)
    if (tableOrder !== 0) return tableOrder
    const fromOrder = compareCodePoints(a.from, b.from)
    if (fromOrder !== 0) return fromOrder
    return compareCodePoints(a.to, b.to)
  })
}

function refreshEqual(
  oldRefresh: MaterializedViewRefresh | undefined,
  newRefresh: MaterializedViewRefresh | undefined
): boolean {
  return shapeKey(oldRefresh ?? null) === shapeKey(newRefresh ?? null)
}

function recreateMaterializedView(newDef: MaterializedViewDefinition): MigrationOperation[] {
  return [
    {
      type: 'drop_materialized_view',
      key: definitionKey(newDef),
      risk: 'caution',
      sql: `DROP TABLE IF EXISTS ${renderQualifiedName(newDef.database, newDef.name)} SYNC;`,
    },
    {
      type: 'create_materialized_view',
      key: definitionKey(newDef),
      risk: 'caution',
      sql: toCreateSQL(newDef),
    },
  ]
}

/**
 * MODIFY QUERY keeps a view feeding its target, so a new query misses no INSERT.
 * A query that names a table without its database could then read another one,
 * so its view is recreated.
 */
function diffMaterializedView(
  oldDef: MaterializedViewDefinition,
  newDef: MaterializedViewDefinition
): MigrationOperation[] {
  const oldAppend = oldDef.refresh?.append === true
  const newAppend = newDef.refresh?.append === true
  const hasOldRefresh = oldDef.refresh !== undefined
  const hasNewRefresh = newDef.refresh !== undefined

  const queryChanged = !sameStoredSQL(oldDef.as, newDef.as)

  const structuralChange =
    (queryChanged && (hasNewRefresh || hasUnqualifiedReference(oldDef.as) || hasUnqualifiedReference(newDef.as))) ||
    newDef.to.database !== oldDef.to.database ||
    newDef.to.name !== oldDef.to.name ||
    viewSecurityChanged(oldDef, newDef) ||
    hasOldRefresh !== hasNewRefresh ||
    oldAppend !== newAppend

  if (structuralChange) {
    return recreateMaterializedView(newDef)
  }

  const queryOps: MigrationOperation[] = queryChanged
    ? [{ type: 'alter_materialized_view_modify_query', key: `${definitionKey(newDef)}:query`, risk: 'caution', sql: renderAlterModifyQuery(newDef) }]
    : []
  const refreshOps: MigrationOperation[] =
    hasNewRefresh && !refreshEqual(oldDef.refresh, newDef.refresh)
      ? [
          {
            type: 'alter_materialized_view_modify_refresh',
            key: `materialized_view:${newDef.database}.${newDef.name}:refresh`,
            risk: 'caution',
            sql: renderAlterModifyRefresh(newDef),
          },
        ]
      : []
  return [...queryOps, ...refreshOps, ...diffComment(oldDef, newDef)]
}

/**
 * Plans changed materialized views once the other operations are known, and
 * recreates a view whose new query is not valid until the migration has run, or
 * whose old query would break before that. `changedObjects` are renamed or have
 * column statements, which affects both.
 */
function diffMaterializedViews(
  views: ReadonlyArray<[MaterializedViewDefinition, MaterializedViewDefinition]>,
  operations: readonly MigrationOperation[],
  changedObjects: ReadonlySet<string>,
  oldGraph: DependencyGraph,
  newGraph: DependencyGraph
): MigrationOperation[] {
  const withKeys = (prefix: string) =>
    new Set([...changedObjects, ...operations.filter((op) => op.type.startsWith(prefix)).map((op) => op.key)])
  // CREATE OR REPLACE creates an object without dropping it, so old queries can keep reading it.
  const created = withKeys('create_')
  const dropped = withKeys('drop_')
  const plans = views.map(([oldDef, newDef]) => ({ newDef, key: definitionKey(newDef), operations: diffMaterializedView(oldDef, newDef) }))
  for (const { key, operations } of plans) {
    if (operations.some((op) => op.type !== 'alter_table_modify_comment')) created.add(key)
  }
  const recreateReaders = (graph: DependencyGraph, changed: ReadonlySet<string>) => {
    for (const plan of plans) {
      if (plan.operations.some((op) => op.type === 'alter_materialized_view_modify_query') &&
        [...reachable(graph, plan.key)].some((read) => read !== plan.key && changed.has(read))) plan.operations = recreateMaterializedView(plan.newDef)
    }
  }
  recreateReaders(newGraph, created)
  for (const { key, operations } of plans) {
    if (operations.some((op) => op.type === 'drop_materialized_view')) dropped.add(key)
  }
  // `reachable` follows every dependency, so one pass finds every reader of a recreated view.
  recreateReaders(oldGraph, dropped)
  return plans.flatMap((plan) => plan.operations)
}

function dictionaryComparisonShape(def: DictionaryDefinition, omitSource: boolean) {
  // The comment is compared on its own (diffComment), so changing only it
  // plans COMMENT, not a CREATE OR REPLACE.
  const { comment: _comment, createMode: _createMode, renamedFrom: _renamedFrom, source, ...rest } = def
  const shape = { ...rest, lifetime: dictionaryLifetimeFingerprint(def.lifetime) }
  return omitSource ? shape : { ...shape, source }
}

const LIFETIME_RANGE_RE = /^MIN\s+(\S+)\s+MAX\s+(\S+)$|^MAX\s+(\S+)\s+MIN\s+(\S+)$/i

/**
 * ClickHouse stores `LIFETIME(300)` as `LIFETIME(MIN 0 MAX 300)` and
 * `LIFETIME(MAX 300 MIN 10)` as `LIFETIME(MIN 10 MAX 300)`, so a dictionary
 * pulled back compares by that stored form.
 */
function dictionaryLifetimeFingerprint(lifetime: string): string {
  const trimmed = lifetime.trim()
  if (/^\d+$/.test(trimmed)) return `MIN 0 MAX ${trimmed}`
  const range = LIFETIME_RANGE_RE.exec(trimmed)
  if (!range) return trimmed
  return range[1] !== undefined ? `MIN ${range[1]} MAX ${range[2]}` : `MIN ${range[4]} MAX ${range[3]}`
}

// chkit renders `INDEX name (expr)`. Stock ClickHouse stores `s` for `(s)`,
// ObsessionDB keeps `(s)`, so the parentheses around the whole expression are
// not compared (#512). Inside the rendered parentheses `(a, b)` and `a, b` are
// the same tuple, and `((s))`, `(s)` and `s` the same expression.
function sameIndex(left: SkipIndexDefinition, right: SkipIndexDefinition): boolean {
  if (left.type === 'text' && right.type === 'text') return textIndexFingerprint(left) === textIndexFingerprint(right)
  const { expression: before, ...oldShape } = left
  const { expression: after, ...newShape } = right
  return shapeKey(oldShape) === shapeKey(newShape)
    && (sqlExpressionFingerprint(before) === sqlExpressionFingerprint(after)
      || sameStoredSQL(stripAllWrappingParens(before), stripAllWrappingParens(after)))
}

function diffDictionary(
  oldDef: DictionaryDefinition,
  newDef: DictionaryDefinition
): MigrationOperation[] {
  const omitSource = dictionarySourceIsHidden(newDef.source) || sameStoredSQL(oldDef.source, newDef.source, 'literal')
  const { layout: oldLayout, ...before } = dictionaryComparisonShape(oldDef, omitSource)
  const { layout: newLayout, ...after } = dictionaryComparisonShape(newDef, omitSource)
  if (sameStoredSQL(oldLayout, newLayout, 'literal') && shapeKey(before) === shapeKey(after)) return diffComment(oldDef, newDef)

  return [
    {
      type: 'create_dictionary',
      key: definitionKey(newDef),
      risk: 'caution',
      sql: renderDictionarySQL(newDef, true),
    },
  ]
}

/** Reports every blocked column of the table at once, not one per generate run. */
function assertColumnKinds(newDef: TableDefinition, changes: NamedDiffChange<ColumnDefinition>[]): void {
  const issues = changes.flatMap(({ name, oldItem, newItem }): ValidationIssue[] => {
    const oldKind = oldItem.defaultKind ?? 'DEFAULT'
    const newKind = newItem.defaultKind ?? 'DEFAULT'
    if (oldKind === newKind || ![oldKind, newKind].some((kind) => kind === 'ALIAS' || kind === 'EPHEMERAL')) return []
    return [{
      code: 'column_kind_change_unsupported', kind: 'table', database: newDef.database, name: newDef.name,
      message: `Cannot automatically change column ${newDef.database}.${newDef.name}.${name} from ${oldKind} to ${newKind}; storage-kind conversions involving ALIAS or EPHEMERAL are not supported. Keep the column declared as ${oldKind} in the schema.`,
    }]
  })
  if (issues.length > 0) throw new ChxValidationError(issues)
}

function columnChangeOperations(newDef: TableDefinition, { name, oldItem, newItem }: NamedDiffChange<ColumnDefinition>): MigrationOperation[] {
  const ops: MigrationOperation[] = []
  const oldKind = oldItem.defaultKind ?? 'DEFAULT'
  const newKind = newItem.defaultKind ?? 'DEFAULT'
  const key = `table:${newDef.database}.${newDef.name}:column:${name}`
  const removeComment = oldItem.comment !== undefined && newItem.comment === undefined
  if (isCommentOnlyChange(oldItem, newItem)) {
    ops.push({
      type: 'alter_table_modify_column',
      key,
      risk: 'safe',
      sql: removeComment ? renderAlterRemoveColumnComment(newDef, name) : renderAlterCommentColumn(newDef, newItem),
    })
    return ops
  }
  const removeExpression = renderAlterRemoveColumnExpression(newDef, newItem, oldItem)
  // Its own operation: migrate pairs each `-- operation:` marker with exactly one statement.
  if (removeExpression) ops.push({ type: 'alter_table_modify_column', key, risk: 'caution', sql: removeExpression })
  // MODIFY COLUMN without COMMENT keeps the old comment.
  if (removeComment) ops.push({ type: 'alter_table_modify_column', key, risk: 'safe', sql: renderAlterRemoveColumnComment(newDef, name) })
  // MODIFY COLUMN without a codec keeps the stored one: a removal is always
  // REMOVE CODEC, its own operation before any other change (#465).
  const codecRemoved = Boolean(oldItem.codec) && !newItem.codec
  if (codecRemoved) ops.push({ type: 'alter_table_modify_column', key, risk: 'caution', sql: renderAlterRemoveCodec(newDef, name) })
  // MODIFY COLUMN without a TTL keeps the stored one.
  const ttlRemoved = oldItem.ttl !== undefined && newItem.ttl === undefined
  if (ttlRemoved) ops.push({ type: 'alter_table_modify_column', key, risk: 'caution', sql: renderAlterRemoveColumnTTL(newDef, name) })
  // The removals above already reach the schema when nothing else changed.
  const removed = { ...(removeComment && { comment: undefined }), ...(codecRemoved && { codec: undefined }), ...(ttlRemoved && { ttl: undefined }) }
  if ((codecRemoved || ttlRemoved) && shapeKey({ ...normalizeColumn(oldItem), ...removed }) === shapeKey({ ...normalizeColumn(newItem), ...removed })) return ops
  ops.push( {
    type: 'alter_table_modify_column',
    key,
    risk: 'caution',
    sql: renderAlterModifyColumn(newDef, newItem),
    ...((oldKind === 'DEFAULT' || oldKind === 'MATERIALIZED' || newKind === 'DEFAULT' || newKind === 'MATERIALIZED') && (oldItem.default !== newItem.default || oldKind !== newKind)
      ? { warning: `Changing the expression for ${newDef.database}.${newDef.name}.${name} does not rewrite stored historical values. Review a separate MATERIALIZE COLUMN migration if a rewrite is required; never reconstruct values from discarded EPHEMERAL inputs.` }
      : {}),
  })
  return ops
}

/** The other changes of the renamed columns of a table that `renameChangedColumns` renamed. */
export function planRenamedColumnChanges(renamed: TableDefinition, next: SchemaDefinition[], renames: readonly ColumnRename[]): MigrationOperation[] {
  const newDef = next.find((def): def is TableDefinition => def.kind === 'table' && def.database === renamed.database && def.name === renamed.name)
  if (!newDef) return []
  const names = new Set(renames.flatMap((rename) => (rename.database === newDef.database && rename.table === newDef.name ? [rename.to] : [])))
  const changed = changedColumns(renamed, newDef).filter(({ name }) => names.has(name))
  assertColumnKinds(newDef, changed)
  return changed.flatMap((change) => columnChangeOperations(newDef, change))
}

function diffTables(oldDef: TableDefinition, newDef: TableDefinition): TableDiffResult {
  if (isKafkaEngine(oldDef.engine) || isKafkaEngine(newDef.engine)) {
    const settings = (def: TableDefinition) => Object.fromEntries(
      Object.entries(def.settings ?? {}).map(([key, value]) => [key, kafkaSettingFingerprint(value)])
    )
    if (requiresTableRecreate(oldDef, newDef)
      || shapeKey(oldDef.columns.map(column => [column.name, normalizeColumn(column)])) !== shapeKey(newDef.columns.map(column => [column.name, normalizeColumn(column)]))
      || diffSettings(settings(oldDef), settings(newDef)).changes.length > 0
      || (oldDef.comment ?? '') !== (newDef.comment ?? '')) {
      throw new ChxValidationError([{
        code: 'kafka_change_requires_replacement', kind: 'table', database: newDef.database, name: newDef.name,
        message: `Kafka table ${newDef.database}.${newDef.name} requires an explicit replacement; column, engine and setting ALTERs are not supported. Remove the queue and its consuming materialized views from the schema and generate a drop migration, then re-add the updated definitions and generate a create migration. Review both migrations and consumer-group/offset behavior before applying with --allow-destructive.`,
      }])
    }
    return { operations: [], renameSuggestions: [] }
  }
  const addition = sortingKeyAddition(oldDef, newDef)
  if (requiresTableRecreate(oldDef, newDef, addition)) {
    return {
      operations: [
        {
          type: 'drop_table',
          key: definitionKey(newDef),
          risk: recreateDropRisk(oldDef),
          sql: `DROP TABLE IF EXISTS ${renderQualifiedName(newDef.database, newDef.name)};`,
        },
        {
          type: 'create_table',
          key: definitionKey(newDef),
          risk: 'safe',
          sql: toCreateSQL({ ...newDef, as: undefined }),
        },
      ],
      renameSuggestions: [],
    }
  }

  const ops: MigrationOperation[] = []
  const columnDiff = diffByName(
    oldDef.columns,
    newDef.columns,
    (column) => column.name,
    (left, right) => shapeKey(normalizeColumn(left)) === shapeKey(normalizeColumn(right))
  )
  const droppedColumns = columnDiff.removed
  assertColumnKinds(newDef, columnDiff.changed)
  const addedCycle = ttlCycleColumns(newDef, columnDiff.added)
  for (const column of columnDiff.added) {
    const key = `table:${newDef.database}.${newDef.name}:column:${column.name}`
    ops.push( {
      type: 'alter_table_add_column',
      key,
      risk: column === addition ? 'caution' : 'safe',
      sql: renderAlterAddColumn(newDef, addedCycle.has(column) ? { ...column, ttl: undefined } : column, column === addition),
    })
    if (addedCycle.has(column)) ops.push({ type: 'alter_table_modify_column', key, risk: 'caution', sql: renderAlterModifyColumn(newDef, column) })
  }
  for (const change of columnDiff.changed) ops.push(...columnChangeOperations(newDef, change))
  const removedCycle = ttlCycleColumns(oldDef, columnDiff.removed)
  for (const column of columnDiff.removed) {
    const key = `table:${newDef.database}.${newDef.name}:column:${column.name}`
    if (removedCycle.has(column)) ops.push({ type: 'alter_table_modify_column', key, risk: 'caution', sql: renderAlterRemoveColumnTTL(newDef, column.name) })
    ops.push( {
      type: 'alter_table_drop_column',
      key,
      risk: 'danger',
      sql: renderAlterDropColumn(newDef, column.name),
    })
  }

  const indexDiff = diffByName(
    oldDef.indexes ?? [],
    newDef.indexes ?? [],
    (index) => index.name,
    sameIndex
  )
  for (const index of indexDiff.added) {
    ops.push( {
      type: 'alter_table_add_index',
      key: `table:${newDef.database}.${newDef.name}:index:${index.name}`,
      risk: 'caution',
      sql: renderAlterAddIndex(newDef, index),
    })
  }
  for (const { name, newItem } of indexDiff.changed) {
    ops.push( {
      type: 'alter_table_drop_index',
      key: `table:${newDef.database}.${newDef.name}:index:${name}`,
      risk: 'caution',
      sql: renderAlterDropIndex(newDef, name),
    })
    ops.push( {
      type: 'alter_table_add_index',
      key: `table:${newDef.database}.${newDef.name}:index:${name}`,
      risk: 'caution',
      sql: renderAlterAddIndex(newDef, newItem),
    })
  }
  for (const index of indexDiff.removed) {
    ops.push( {
      type: 'alter_table_drop_index',
      key: `table:${newDef.database}.${newDef.name}:index:${index.name}`,
      risk: 'caution',
      sql: renderAlterDropIndex(newDef, index.name),
    })
  }

  const constraintDiff = diffByName(
    oldDef.constraints ?? [],
    newDef.constraints ?? [],
    (constraint) => constraint.name,
    (left, right) => constraintKind(left) === constraintKind(right)
      && sameStoredSQL(constraintExpression(left), constraintExpression(right))
  )
  const addConstraint = (constraint: TableConstraintDefinition): MigrationOperation => ({
    type: 'alter_table_add_constraint',
    key: `table:${newDef.database}.${newDef.name}:constraint:${constraint.name}`,
    risk: 'caution',
    sql: renderAlterAddConstraint(newDef, constraint),
    warning: constraintWarning(newDef, constraint),
  })
  const dropConstraint = (name: string): MigrationOperation => ({
    type: 'alter_table_drop_constraint',
    key: `table:${newDef.database}.${newDef.name}:constraint:${name}`,
    risk: 'caution',
    sql: renderAlterDropConstraint(newDef, name),
  })
  for (const constraint of constraintDiff.added) ops.push(addConstraint(constraint))
  for (const { name, newItem } of constraintDiff.changed) ops.push(dropConstraint(name), addConstraint(newItem))
  for (const constraint of constraintDiff.removed) ops.push(dropConstraint(constraint.name))

  const projectionDiff = diffByName(
    oldDef.projections ?? [],
    newDef.projections ?? [],
    (projection) => projection.name,
    (left, right) => isIndexProjection(left)
      ? isIndexProjection(right) && left.type === right.type && sameStoredSQL(left.index, right.index)
      : !isIndexProjection(right) && sameStoredSQL(left.query, right.query)
  )
  for (const projection of projectionDiff.added) {
    ops.push( {
      type: 'alter_table_add_projection',
      key: `table:${newDef.database}.${newDef.name}:projection:${projection.name}`,
      risk: 'caution',
      sql: renderAlterAddProjection(newDef, projection),
    })
  }
  for (const { name, newItem } of projectionDiff.changed) {
    ops.push( {
      type: 'alter_table_drop_projection',
      key: `table:${newDef.database}.${newDef.name}:projection:${name}`,
      risk: 'caution',
      sql: renderAlterDropProjection(newDef, name),
    })
    ops.push( {
      type: 'alter_table_add_projection',
      key: `table:${newDef.database}.${newDef.name}:projection:${name}`,
      risk: 'caution',
      sql: renderAlterAddProjection(newDef, newItem),
    })
  }
  for (const projection of projectionDiff.removed) {
    ops.push( {
      type: 'alter_table_drop_projection',
      key: `table:${newDef.database}.${newDef.name}:projection:${projection.name}`,
      risk: 'caution',
      sql: renderAlterDropProjection(newDef, projection.name),
    })
  }

  const settingDiff = diffSettings(oldDef.settings ?? {}, newDef.settings ?? {})
  for (const change of settingDiff.changes) {
    if (change.kind === 'reset') {
      ops.push( {
        type: 'alter_table_reset_setting',
        key: `table:${newDef.database}.${newDef.name}:setting:${change.key}`,
        risk: 'caution',
        sql: renderAlterResetSetting(newDef, change.key),
      })
      continue
    }
    ops.push( {
      type: 'alter_table_modify_setting',
      key: `table:${newDef.database}.${newDef.name}:setting:${change.key}`,
      risk: 'caution',
      sql: renderAlterModifySetting(newDef, change.key, change.value),
    })
  }

  const samplingKey = (def: TableDefinition) => def.sampleBy &&
    plannedSamplingFingerprint(renderKeyClauseColumns([def.sampleBy], new Set(def.columns.map(column => column.name))))
  if (samplingKey(oldDef) !== samplingKey(newDef)) {
    ops.push({
      type: 'alter_table_modify_sample_by',
      key: `table:${newDef.database}.${newDef.name}:sample_by`,
      risk: 'caution',
      sql: renderAlterModifySampleBy(newDef),
    })
  }

  if ((oldDef.ttl ?? '') !== (newDef.ttl ?? '')) {
    ops.push( {
      type: 'alter_table_modify_ttl',
      key: `table:${newDef.database}.${newDef.name}:ttl`,
      risk: 'caution',
      sql: renderAlterModifyTTL(newDef, newDef.ttl),
    })
  }
  ops.push(...diffComment(oldDef, newDef))

  return {
    operations: ops,
    renameSuggestions: inferColumnRenameSuggestions(newDef, columnDiff.added.filter(column => column !== addition), droppedColumns),
  }
}

function constraintWarning(def: TableDefinition, constraint: TableConstraintDefinition): string {
  const subject = `Constraint ${constraint.name} on ${def.database}.${def.name}`
  return constraintKind(constraint) === 'CHECK'
    ? `${subject} applies to new INSERTs only: ClickHouse does not validate existing rows, and INSERTs with a row that fails the CHECK are rejected. Make sure every writer produces valid rows before applying.`
    : `${subject} is an ASSUME constraint: ClickHouse never validates it, and queries optimized with optimize_using_constraints trust it, so an assumption that does not hold returns wrong results.`
}

type PlanDiffOptions = CanonicalizeOptions & {
  cluster?: string
  deferInitialLoadValidation?: boolean
  deferTypeChangeGroups?: boolean
  /** Names from before each table or dictionary rename, mapped to the renamed definition's key. */
  renamed?: ReadonlyMap<string, string>
}

export function planDiff(
  oldDefinitions: SchemaDefinition[],
  newDefinitions: SchemaDefinition[],
  options: PlanDiffOptions = {}
): MigrationPlan {
  for (const def of oldDefinitions) assertSnapshotSettingKeys(def)
  const oldCanonical = canonicalizeDefinitions(oldDefinitions, options)
  const newCanonical = canonicalizeDefinitions(newDefinitions, options)
  assertValidDefinitions(newCanonical)
  if (options.cluster) {
    const replicated = newCanonical.find((def) => def.kind === 'database' && engineName(def.engine ?? '') === 'Replicated')
    if (replicated) {
      throw new ChxValidationError([{
        code: 'invalid_database_engine', kind: 'database', database: replicated.name, name: replicated.name,
        message: `Database ${replicated.name} uses Replicated, which rejects ON CLUSTER for its objects. Remove clickhouse.cluster or use a different database engine.`,
      }])
    }
  }
  const oldMap = createMap(oldCanonical)
  const newMap = createMap(newCanonical)
  // Renamed objects and tables with column statements.
  const changedObjects = new Set(options.renamed?.values())
  const operations: MigrationOperation[] = []
  const renameSuggestions: ColumnRenameSuggestion[] = []
  const previousDatabases = new Set(oldCanonical.map((def) => def.database))
  const databasesToCreate = new Set<string>()
  const changedViews: Array<[MaterializedViewDefinition, MaterializedViewDefinition]> = []

  for (const oldDef of oldCanonical) {
    if (oldDef.kind === 'database' || newMap.has(definitionKey(oldDef))) continue
    pushDropOperation(operations, oldDef, 'danger')
  }

  for (const newDef of newCanonical) {
    const key = definitionKey(newDef)
    const oldDef = oldMap.get(key)
    if (!oldDef) continue

    if (newDef.kind === 'table' && oldDef.kind === 'table') {
      const diffResult = diffTables(oldDef, newDef)
      if (diffResult.operations.some((op) => isColumnStatement(op) && op.type !== 'alter_table_modify_ttl')) {
        changedObjects.add(key)
      }
      operations.push(...diffResult.operations)
      renameSuggestions.push(...diffResult.renameSuggestions)
      continue
    }

    if (newDef.kind === oldDef.kind && newDef.kind === 'view' && oldDef.kind === 'view') {
      if (!sameStoredSQL(oldDef.as, newDef.as) || viewSecurityChanged(oldDef, newDef)) {
        if (newDef.createMode !== 'orReplace') pushDropOperation(operations, oldDef, 'caution')
        pushCreateOperation(operations, newDef, 'caution')
      } else {
        operations.push(...diffComment(oldDef, newDef))
      }
      continue
    }

    if (
      newDef.kind === oldDef.kind &&
      newDef.kind === 'materialized_view' &&
      oldDef.kind === 'materialized_view'
    ) {
      changedViews.push([oldDef, newDef])
      continue
    }

    if (newDef.kind === oldDef.kind && newDef.kind === 'dictionary' && oldDef.kind === 'dictionary') {
      operations.push(...diffDictionary(oldDef, newDef))
      continue
    }

    if (oldDef.kind !== 'database' && newDef.kind !== oldDef.kind) {
      pushDropOperation(operations, oldDef, 'danger')
    }
  }

  for (const newDef of newCanonical) {
    const key = definitionKey(newDef)
    const oldDef = oldMap.get(key)
    if (oldDef && oldDef.kind === newDef.kind) continue
    if (newDef.kind === 'database') {
      if (!previousDatabases.has(newDef.name)) databasesToCreate.add(newDef.name)
      continue
    }
    if (!newMap.has(`database:${newDef.database}`)) databasesToCreate.add(newDef.database)
    pushCreateOperation(operations, newDef, 'safe')
  }

  if (changedViews.length) {
    const oldGraph = buildDependencyGraph(oldCanonical, 'order', [], options.renamed)
    operations.push(...diffMaterializedViews(changedViews, operations, changedObjects, oldGraph, buildDependencyGraph(newCanonical)))
  }

  for (const name of databasesToCreate) {
    const key = `database:${name}`
    operations.push({ type: 'create_database', key, risk: 'safe', sql: toCreateSQL(newMap.get(key) ?? database({ name })) })
  }

  const compareKeys = operationKeyComparator(newCanonical)
  operations.sort((a, b) => operationRank(a) - operationRank(b) || compareKeys(a, b))
  const ordered = orderOperations(operations, {
    drop: invertDependencyGraph(buildDependencyGraph(oldCanonical)),
    create: createOrderGraph(newCanonical, operations),
    previous: oldCanonical,
    next: newCanonical,
  })

  // The CLI validates the selected tables after applying --table and renames.
  if (!options.deferInitialLoadValidation) {
    const whitespaceIssues = validateQuotedWhitespaceChanges(oldCanonical, newCanonical)
    if (whitespaceIssues.length) throw new ChxValidationError(whitespaceIssues)
    assertInitialLoadsSafe(ordered, oldCanonical, newCanonical, options.cluster)
  }
  const riskSummary: Record<RiskLevel, number> = { safe: 0, caution: 0, danger: 0 }
  for (const operation of ordered) {
    riskSummary[operation.risk] = (riskSummary[operation.risk] ?? 0) + 1
  }

  return {
    // The CLI groups them after it adds renames, which change the order.
    operations: options.deferTypeChangeGroups ? ordered : groupTypeChanges(ordered, { previous: oldCanonical, next: newCanonical }),
    riskSummary,
    renameSuggestions: renameSuggestions.sort((a, b) => {
      const tableOrder = compareCodePoints(`${a.database}.${a.table}`, `${b.database}.${b.table}`)
      if (tableOrder !== 0) return tableOrder
      const fromOrder = compareCodePoints(a.from, b.from)
      if (fromOrder !== 0) return fromOrder
      return compareCodePoints(a.to, b.to)
    }),
  }
}

function reachable(graph: DependencyGraph, start: string, through?: ReadonlySet<string>): Set<string> {
  const found = new Set(graph.get(start))
  for (const key of found) {
    if (through && !through.has(key)) continue
    for (const next of graph.get(key) ?? []) found.add(next)
  }
  return found
}

function possibleLoadSources(next: SchemaDefinition[], previous: SchemaDefinition[] = []) {
  const graph = buildDependencyGraph(next, 'validate', previous)
  const definitions = [...previous, ...next]
  const indirect = new Set(definitions.filter((def) => def.kind !== 'table' || isIndirectLoadEngine(def.engine)).map(definitionKey))
  return { graph, reads: (load: string) => reachable(graph, load, indirect) }
}

// Prefer possible sources before new loads, but never reverse a definite dependency.
function createOrderGraph(next: SchemaDefinition[], operations: MigrationOperation[]): DependencyGraph {
  const order = buildDependencyGraph(next)
  const loads = new Set(next.filter((def) => def.kind === 'table' && def.as).map(definitionKey))
  if (!loads.size) return order
  // Recreated views need the same inputs as new ones. Recreated tables never reload.
  for (const op of operations) if (op.type === 'drop_table') loads.delete(op.key)
  const paths = operations.filter((op) =>
    op.type === 'create_view' || op.type === 'create_materialized_view' || (op.type === 'create_table' && loads.has(op.key))
  )
  if (!paths.length) return order
  const { graph, reads } = possibleLoadSources(next)
  // A possible reader cannot safely move ahead of the load. Validation checks
  // the final order after scoping and rejects unresolved cycles.
  const readers = invertDependencyGraph(graph)
  const result = new Map(order)
  for (const { key } of paths) {
    const downstream = reachable(readers, key)
    const prerequisites = new Set(order.get(key))
    for (const source of reads(key)) {
      if (source !== key && !downstream.has(source)) prerequisites.add(source)
    }
    result.set(key, prerequisites)
  }
  return result
}

// The CLI checks the final operations after rename selection and --table filtering.
export function assertInitialLoadsSafe(
  operations: MigrationOperation[],
  previous: SchemaDefinition[],
  next: SchemaDefinition[],
  cluster?: string,
): void {
  const created = new Set(operations.filter((op) => op.type === 'create_table').map((op) => op.key))
  const old = createMap(previous)
  const loads = next.filter((def): def is TableDefinition => def.kind === 'table' && def.as !== undefined && created.has(definitionKey(def)) && !old.has(definitionKey(def)))
  if (!loads.length) return

  const recreatedViews = new Set(operations.filter((op) => op.type === 'create_view').map((op) => op.key))
  const changed = new Set<string>()
  const shapeChanges = new Set([...created, ...recreatedViews])
  const createOrder = new Map<string, number>()
  for (const [index, op] of operations.entries()) {
    if (op.type.startsWith('create_')) createOrder.set(op.key, index)
    if (op.type === 'drop_view' && recreatedViews.has(op.key)) continue
    if (op.type.startsWith('drop_')) changed.add(op.key)
    if (op.type === 'alter_table_modify_ttl') changed.add(op.key.replace(/:ttl$/, ''))
    if (op.type === 'create_dictionary' || op.type === 'create_materialized_view') shapeChanges.add(op.key)
    if (op.type === 'alter_table_drop_column' || (op.type === 'alter_table_modify_column' && op.risk !== 'safe')) {
      changed.add(op.key.replace(/:column:.*/s, ''))
    }
    if (op.type === 'alter_materialized_view_modify_query') shapeChanges.add(op.key.replace(/:query$/, ''))
    if (op.type === 'alter_table_add_column' || op.type === 'alter_table_rename_column') {
      shapeChanges.add(op.key.replace(/:column(?:_rename)?:.*/s, ''))
    }
  }
  const { graph, reads } = possibleLoadSources(next, previous)
  const possibleReaders = invertDependencyGraph(graph)
  const order = buildDependencyGraph(next)
  const readers = invertDependencyGraph(order)
  for (const def of loads) {
    const load = definitionKey(def)
    const downstream = reachable(readers, load)
    const required = reachable(order, load)
    const potentialReaders = reachable(possibleReaders, load)
    const loadAt = createOrder.get(load) ?? Infinity
    const source = [...reads(load)].find((key) => {
      if (key === load) return false
      if (changed.has(key)) return true
      if (downstream.has(key) && !required.has(key)) return false
      const createdAt = createOrder.get(key)
      return (def.inferredColumns && shapeChanges.has(key))
        || (createdAt !== undefined && (createdAt > loadAt || (potentialReaders.has(key) && !required.has(key))))
    })
    if (!cluster && !source) continue
    const target = renderQualifiedName(def.database, def.name)
    throw new ChxValidationError([{
      code: 'invalid_table_select', kind: 'table', database: def.database, name: def.name,
      message: source
        ? `${target} reads ${source}, which this migration changes or may create too late. Generate the load and source change in separate migrations. Apply source changes before inferring new columns.`
        : `${target} cannot load with CREATE TABLE AS SELECT ON CLUSTER because each replica would insert rows. Create the table and load the data separately.`,
    }])
  }
}

// Skip indexes, constraints and projections that read a column block its DROP
// COLUMN (and a changed column's MODIFY), so their drops run before every other
// ALTER. Their adds keep key order, which puts them after the column ALTERs.
const DEPENDENT_DROPS: ReadonlySet<MigrationOperation['type']> = new Set([
  'alter_table_drop_index',
  'alter_table_drop_constraint',
  'alter_table_drop_projection',
])

// drop_* 0, alter_* 1, create_database 2, create_table 3, create_view 4, other creates 5.
function operationRank(op: MigrationOperation): number {
  if (op.type.startsWith('drop_')) return 0
  if (op.type.startsWith('alter_')) return 1
  if (op.type === 'create_database') return 2
  if (op.type === 'create_table') return 3
  if (op.type === 'create_view') return 4
  return 5
}

// The sort is stable, so operations that share a key keep the order diffTables
// pushed them in: a column's REMOVE DEFAULT before its MODIFY COLUMN.
export function operationKeyComparator(definitions: SchemaDefinition[]) {
  // Overlay requires its source databases to exist, including ones created implicitly.
  const overlays = new Set(definitions
    .filter((def) => def.kind === 'database' && engineName(def.engine ?? '') === 'Overlay')
    .map(definitionKey))
  return (a: MigrationOperation, b: MigrationOperation) => {
    if (a.type === 'create_database' && b.type === 'create_database') {
      return Number(overlays.has(a.key)) - Number(overlays.has(b.key)) || compareCodePoints(a.key, b.key)
    }
    return alterRank(a) - alterRank(b) || compareCodePoints(a.key, b.key)
  }
}

export function alterRank(op: MigrationOperation): number {
  if (op.key.endsWith(':setting:compatibility_allow_sampling_expression_not_in_primary_key') ||
      op.key.endsWith(':setting:check_sample_column_is_correct')) {
    if (op.type === 'alter_table_modify_setting') return 0
    if (op.type === 'alter_table_reset_setting') return 2
  }
  return DEPENDENT_DROPS.has(op.type) ? 0 : 1
}

/**
 * Reorders the drop and create segments of a (rank, key)-sorted plan by object
 * dependencies (#231): drops run dependents first, creates run dependencies
 * first. Alters and create_database keep their place, except that the column
 * statements of a table are ordered by the columns they read and remove.
 */
function orderOperations(
  sorted: MigrationOperation[],
  prerequisites: { drop: DependencyGraph; create: DependencyGraph } & ColumnStatementDefinitions
): MigrationOperation[] {
  const drops = sorted.filter((op) => operationRank(op) === 0)
  const middle = sorted.filter((op) => operationRank(op) === 1 || operationRank(op) === 2)
  const creates = sorted.filter((op) => operationRank(op) >= 3)
  return [
    ...orderByDependencies(drops, (op) => op.key, (key) => prerequisites.drop.get(key) ?? []),
    ...orderColumnStatements(middle, prerequisites, []),
    ...orderByDependencies(creates, (op) => op.key, (key) => prerequisites.create.get(key) ?? []),
  ]
}
