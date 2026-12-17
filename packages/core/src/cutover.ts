import { canonicalizeDefinition, definitionKey } from './canonical.js'
import { assertSnapshotSettingKeys } from './validate.js'
import { engineName } from './engine.js'
import { renderQualifiedName } from './identifier.js'
import { isKafkaEngine } from './kafka.js'
import { STRICT_READ_SETTINGS } from './read-settings.js'
import {
  ChxValidationError,
  type ColumnDefinition,
  type MigrationOperation,
  type SchemaDefinition,
  type TableDefinition,
} from './model.js'
import { columnTypeFingerprint, keyFingerprint, renderColumnType, toCreateSQL } from './sql.js'
import { splitTopLevelComma } from './key-clause.js'
import { identifierName, isTrivia, sqlTokens, type SQLToken, tokenizeSQL } from './sql-lexer.js'
import {
  DEFAULT_INDEX_GRANULARITY,
  declaredReadonlySettings,
  readonlySettingsExpectedSQL,
  readonlySettingsFingerprint,
  readonlySettingsLayoutSQL,
} from './table-settings.js'

/**
 * Zero-downtime cutover of a structural table change (`chkit generate
 * --cutover`). Writers keep inserting into the table the whole time.
 *
 * 1. Create a shadow table with the new definition and a mirror materialized
 *    view `FROM <table> TO <shadow>`, so every INSERT that starts from now on
 *    is written to both tables.
 * 2. Wait until every INSERT that was already running has finished: those
 *    built their pipeline before the mirror existed and are not mirrored.
 * 3. Snapshot the table's parts into a frozen copy (`ATTACH PARTITION ALL`,
 *    hard links) and wait for the INSERTs running at that moment, so every
 *    mirrored row of the snapshot has reached the shadow.
 * 4. Copy the snapshot rows whose unique key is not in the shadow yet. Rows
 *    inserted before the mirror are copied, mirrored rows are skipped, and a
 *    retried copy skips what an earlier attempt wrote.
 * 5. Verify per key that the shadow holds exactly the snapshot's rows.
 * 6. `EXCHANGE TABLES` the table and the shadow, then drop the mirror.
 * 7. Reconcile: an INSERT builds its pipeline a few names at a time, so one
 *    that starts at the instant of the swap can resolve the table before it
 *    and the rest after it. It then writes its rows only to the old table:
 *    once, without running any view (the old table no longer has the name the
 *    views read from), or twice, with the views having run (the mirror wrote
 *    the second copy back to the old table). Once no INSERT runs that could
 *    still do that, the rows of the old table whose key the new one lacks are
 *    added to it: rows the old table holds once by an INSERT, which runs the
 *    table's materialized views; rows it holds twice by ATTACH PARTITION from
 *    a staging table, which does not run them a second time.
 * 8. The old table is kept as `<table>_previous` or dropped; the snapshot is
 *    dropped.
 *
 * The unique key is the boundary between mirrored and copied rows, so the
 * cutover requires it: no INSERT may reuse a key that already exists.
 */

export type CutoverCopyMode = 'migration' | 'backfill'
export type CutoverOldTableMode = 'keep' | 'drop'

export const CUTOVER_COPY_MODES: readonly CutoverCopyMode[] = ['migration', 'backfill']
export const CUTOVER_OLD_TABLE_MODES: readonly CutoverOldTableMode[] = ['keep', 'drop']

export interface CutoverRequest {
  database: string
  table: string
  /** Columns that identify a row; no two rows ever share them. */
  key: string[]
}

export interface CutoverOptions {
  copy: CutoverCopyMode
  oldTable: CutoverOldTableMode
  /** `clickhouse.cluster`: DDL runs ON CLUSTER and data steps run on every shard. */
  cluster?: string
  /** `YYYYMMDDHHMMSS`, makes the temporary object names unique per cutover. */
  stamp: string
  /** `clickhouse.indexGranularity`: what a table without `index_granularity` stores. Defaults to 8192. */
  indexGranularity?: number
}

export interface CutoverNames {
  /** Created with the new definition; after the swap it holds the old table. */
  shadow: string
  mirror: string
  snapshot: string
  /** Holds the rows the swap left behind in the old table, until they are attached to the new one. */
  reconcile: string
  /** Final name of the old table with `--cutover-old keep`. */
  previous: string
}

/** Stored as the snapshot table's comment; `plugin backfill --cutover` reads it. */
export interface CutoverMetadata {
  chkitCutover: 1
  database: string
  table: string
  shadow: string
  snapshot: string
  key: string[]
  columns: string[]
}

export interface PlannedCutover {
  request: CutoverRequest
  options: CutoverOptions
  names: CutoverNames
  /** Columns copied and mirrored, with Nested columns listed as their flattened leaves. */
  columns: string[]
  operations: MigrationOperation[]
  /** With `--cutover-old keep`, the old definition as `<table>_previous`. */
  retained?: TableDefinition
}

const PLAIN_MERGE_TREE_ENGINES = new Set(['MergeTree', 'ReplicatedMergeTree', 'SharedMergeTree'])

// Engines whose writers stream batches from a background thread, not from a
// query in system.processes, so the insert barrier cannot see them.
const STREAMING_ENGINES = new Set([
  'Kafka',
  'RabbitMQ',
  'NATS',
  'FileLog',
  'S3Queue',
  'AzureQueue',
  'ObjectStorageQueue',
  'Redis',
])

const COMMENT_PREFIX = 'chkit cutover '

export function cutoverNames(table: string, stamp: string): CutoverNames {
  const shadow = `${table}__cutover_${stamp}`
  return {
    shadow,
    mirror: `${shadow}_mirror`,
    snapshot: `${shadow}_snapshot`,
    reconcile: `${shadow}_reconcile`,
    previous: `${table}_previous`,
  }
}

/** Parses `db.table=col[,col...]` from `--cutover`. */
export function parseCutoverRequest(value: string): CutoverRequest {
  const eq = value.indexOf('=')
  const target = (eq === -1 ? value : value.slice(0, eq)).trim()
  const keyPart = eq === -1 ? '' : value.slice(eq + 1)
  const dot = target.indexOf('.')
  const database = dot === -1 ? '' : target.slice(0, dot).trim()
  const table = dot === -1 ? '' : target.slice(dot + 1).trim()
  if (!database || !table) {
    throw new Error(`Invalid --cutover "${value}". Expected <database>.<table>=<key column>[,<key column>...].`)
  }
  const key = keyPart.split(',').map((column) => column.trim()).filter((column) => column.length > 0)
  if (key.length === 0) {
    throw new Error(
      `--cutover ${target} needs the columns that identify a row: --cutover ${target}=<column>[,<column>...]. ` +
        'A zero-downtime cutover tells copied rows from mirrored rows by that key, so no two rows may share it.'
    )
  }
  return { database, table, key }
}

export function formatCutoverMetadata(metadata: CutoverMetadata): string {
  return `${COMMENT_PREFIX}${JSON.stringify(metadata)}`
}

/** Reads the metadata a cutover stores as its snapshot table's comment, if it is one. */
export function parseCutoverMetadata(comment: string): CutoverMetadata | undefined {
  if (!comment.startsWith(COMMENT_PREFIX)) return undefined
  try {
    const parsed = JSON.parse(comment.slice(COMMENT_PREFIX.length)) as Partial<CutoverMetadata>
    if (
      parsed.chkitCutover !== 1 ||
      typeof parsed.database !== 'string' ||
      typeof parsed.table !== 'string' ||
      typeof parsed.shadow !== 'string' ||
      typeof parsed.snapshot !== 'string' ||
      !Array.isArray(parsed.key) ||
      !Array.isArray(parsed.columns)
    ) {
      return undefined
    }
    return parsed as CutoverMetadata
  } catch {
    return undefined
  }
}

/**
 * Plans the cutover of `request` from `oldDef` to `newDef`. `definitions` is
 * the full new schema, read for writers of the table that the cutover cannot
 * cover. Throws `ChxValidationError` (`cutover_unsupported`) when the change
 * cannot be cut over safely.
 */
export function planCutover(input: {
  oldDef: TableDefinition
  newDef: TableDefinition
  request: CutoverRequest
  options: CutoverOptions
  definitions: SchemaDefinition[]
}): PlannedCutover {
  const { request, options } = input
  const indexGranularity = options.indexGranularity ?? DEFAULT_INDEX_GRANULARITY
  assertSnapshotSettingKeys(input.oldDef)
  // Canonical: a MergeTree table has its index_granularity filled in.
  const oldDef = canonicalTable(input.oldDef, indexGranularity)
  const newDef = canonicalTable(input.newDef, indexGranularity)
  const names = cutoverNames(request.table, options.stamp)
  const declaredColumns = assertCutoverSupported({
    oldDef, newDef, request, options, definitions: input.definitions, names,
    inputColumns: [...input.oldDef.columns, ...input.newDef.columns],
  })
  const copied = oldDef.columns.filter((column) => declaredColumns.includes(column.name))
  const copiedLeaves = copied.flatMap(columnLeaves)
  const columns = copiedLeaves.map((leaf) => leaf.name)
  const snapshotFromSchema = snapshotFromDefinition(oldDef)
  const sql = createCutoverSql({
    database: request.database,
    table: request.table,
    names,
    copiedLeaves,
    copiedColumns: declaredColumns,
    oldColumns: oldDef.columns,
    oldEngine: engineName(oldDef.engine),
    snapshotFromDefinition: snapshotFromSchema,
    flattenNestedVersionReason: flattenNestedVersionReasonFor(oldDef, newDef, snapshotFromSchema),
    key: request.key,
    cluster: options.cluster,
    readonlySettings: declaredReadonlySettings(oldDef.settings, newDef.settings),
    oldSettings: oldDef.settings,
    indexGranularity,
  })
  const metadata: CutoverMetadata = {
    chkitCutover: 1,
    database: request.database,
    table: request.table,
    shadow: names.shadow,
    snapshot: names.snapshot,
    key: request.key,
    columns,
  }

  const operations = buildOperations({ oldDef, newDef, request, options, names, sql, metadata })
  const retained = options.oldTable === 'keep'
    ? { ...withoutRename(input.oldDef), name: names.previous, retainedBy: { cutover: `${request.database}.${request.table}` } }
    : undefined
  return { request, options, names, columns, operations, retained }
}

function buildOperations(input: {
  oldDef: TableDefinition
  newDef: TableDefinition
  request: CutoverRequest
  options: CutoverOptions
  names: CutoverNames
  sql: CutoverSql
  metadata: CutoverMetadata
}): MigrationOperation[] {
  const { oldDef, newDef, request, options, names, sql, metadata } = input
  const { database } = request
  const tableKey = `table:${database}.${request.table}`
  const stepKey = (step: string) => `${tableKey}:cutover:${step}`
  const operations: MigrationOperation[] = [
    {
      type: 'cutover_validate',
      key: stepKey('start'),
      risk: 'caution',
      sql: sql.validateStart,
    },
    {
      type: 'create_table',
      key: `table:${database}.${names.shadow}`,
      risk: 'safe',
      sql: createCutoverTableSQL({ ...withoutRename(newDef), name: names.shadow }),
    },
    {
      type: 'create_materialized_view',
      key: `materialized_view:${database}.${names.mirror}`,
      risk: 'caution',
      sql: sql.createMirror,
      warning: `From here on every INSERT into ${database}.${request.table} is also written to ${database}.${names.shadow}. No INSERT may reuse a key (${request.key.join(', ')}) that already exists, and no mutation (ALTER UPDATE/DELETE, lightweight DELETE, TRUNCATE, partition operations) may run on ${database}.${request.table} until the cutover migration completes.`,
    },
    {
      type: 'cutover_wait_for_inserts',
      key: stepKey('mirror_barrier'),
      risk: 'safe',
      sql: sql.insertBarrier,
      mode: 'barrier',
    },
    {
      type: 'create_table',
      key: `table:${database}.${names.snapshot}`,
      risk: 'safe',
      sql: createSnapshotSQL({ oldDef, request, names, metadata }),
    },
    {
      type: 'cutover_snapshot',
      key: stepKey('snapshot'),
      risk: 'caution',
      sql: sql.attachSnapshot,
      beforeRetry: sql.truncateSnapshot,
    },
    {
      type: 'cutover_wait_for_inserts',
      key: stepKey('snapshot_barrier'),
      risk: 'safe',
      sql: sql.insertBarrier,
      mode: 'barrier',
    },
  ]
  // Replicated tables apply parts asynchronously on the other replicas: the
  // copy and the verification read whichever replica cluster() picks.
  const syncReplicas = (step: string): MigrationOperation[] =>
    sql.syncReplicas.map((statement, index): MigrationOperation => ({
      type: 'cutover_sync_replicas',
      key: stepKey(`${step}_${index === 0 ? 'snapshot' : 'shadow'}`),
      risk: 'safe',
      sql: statement,
    }))
  operations.push(...syncReplicas('sync_before_copy'))
  if (options.copy === 'migration') {
    operations.push({
      type: 'cutover_copy',
      key: stepKey('copy'),
      risk: 'caution',
      sql: sql.copy,
      mode: 'async',
    })
    operations.push(...syncReplicas('sync_before_verify'))
  }
  operations.push(
    {
      type: 'cutover_verify',
      key: stepKey('verify'),
      risk: 'caution',
      sql: options.copy === 'migration' ? sql.verifyAfterCopy : sql.verifyBackfill,
    },
    {
      type: 'cutover_validate',
      key: stepKey('before_exchange'),
      risk: 'caution',
      sql: sql.validateBeforeExchange,
    },
    {
      type: 'exchange_tables',
      key: tableKey,
      risk: 'caution',
      sql: `EXCHANGE TABLES ${renderQualifiedName(database, request.table)} AND ${renderQualifiedName(database, names.shadow)};`,
      beforeRetry: sql.unswappedGuard,
    },
    {
      type: 'drop_materialized_view',
      key: `materialized_view:${database}.${names.mirror}`,
      risk: 'caution',
      sql: `DROP TABLE IF EXISTS ${renderQualifiedName(database, names.mirror)} SYNC;`,
    },
    {
      type: 'cutover_validate',
      key: stepKey('after_exchange'),
      risk: 'caution',
      sql: sql.validateAfterExchange,
    },
    {
      type: 'cutover_wait_for_inserts',
      key: stepKey('exchange_barrier'),
      risk: 'safe',
      sql: sql.insertBarrier,
      mode: 'barrier',
    },
    ...sql.syncAfterExchange.map((statement, index): MigrationOperation => ({
      type: 'cutover_sync_replicas',
      key: stepKey(`sync_before_reconcile_${index === 0 ? 'old' : 'new'}`),
      risk: 'safe',
      sql: statement,
    })),
    {
      type: 'cutover_reconcile',
      key: stepKey('reconcile_unmirrored'),
      risk: 'caution',
      sql: sql.reconcileUnmirrored,
      mode: 'async',
    },
    {
      type: 'create_table',
      key: `table:${database}.${names.reconcile}`,
      risk: 'safe',
      sql: createCutoverTableSQL({ ...withoutRename(newDef), name: names.reconcile }),
    },
    {
      type: 'cutover_reconcile',
      key: stepKey('reconcile'),
      risk: 'caution',
      sql: sql.reconcile,
      mode: 'async',
      beforeRetry: sql.truncateReconcile,
    },
    {
      type: 'cutover_attach',
      key: stepKey('attach_reconciled'),
      risk: 'caution',
      sql: sql.attachReconciled,
      beforeRetry: sql.notAttachedGuard,
    },
    {
      type: 'drop_table',
      key: `table:${database}.${names.reconcile}`,
      risk: 'caution',
      sql: `DROP TABLE IF EXISTS ${renderQualifiedName(database, names.reconcile)} SYNC;`,
    },
  )
  if (options.oldTable === 'keep') {
    operations.push({
      type: 'alter_table_rename_table',
      key: `table:${database}.${names.previous}:rename_table`,
      risk: 'caution',
      sql: `RENAME TABLE IF EXISTS ${renderQualifiedName(database, names.shadow)} TO ${renderQualifiedName(database, names.previous)};`,
    })
  } else {
    operations.push({
      type: 'drop_table',
      key: `table:${database}.${names.shadow}`,
      risk: 'danger',
      sql: `DROP TABLE IF EXISTS ${renderQualifiedName(database, names.shadow)} SYNC;`,
      beforeRetry: sql.swappedGuard,
      warning: `Drops the pre-cutover table ${database}.${names.shadow} (the old ${database}.${request.table}). Use --cutover-old keep to retain it as ${database}.${names.previous}.`,
    })
  }
  operations.push({
    type: 'drop_table',
    key: `table:${database}.${names.snapshot}`,
    risk: 'caution',
    sql: `DROP TABLE IF EXISTS ${renderQualifiedName(database, names.snapshot)} SYNC;`,
  })
  return operations
}

function createCutoverTableSQL(def: TableDefinition): string {
  if (!hasNestedColumns(def)) return toCreateSQL(def)
  return toCreateSQL({ ...def, settings: { ...def.settings, flatten_nested: 1 } })
}

/**
 * The snapshot is created AS the table, so it gets the table's definition as
 * the server stores it. ATTACH PARTITION compares the keys as they are
 * written, so before ClickHouse 26.7 a table created with only ORDER BY does
 * not attach to one that declares PRIMARY KEY (#524). A Replicated table
 * keeps the old definition unless its path in the schema has {uuid}: ClickHouse
 * expands {table} when it creates a table, also in a default_replica_path that
 * chkit cannot see, so a copy could register at the table's own path. The
 * first statement checks that the path the server stores has {uuid} too.
 */
function createSnapshotSQL(input: {
  oldDef: TableDefinition
  request: CutoverRequest
  names: CutoverNames
  metadata: CutoverMetadata
}): string {
  const { oldDef, request, names, metadata } = input
  const comment = formatCutoverMetadata(metadata)
  if (snapshotFromDefinition(oldDef)) {
    return createCutoverTableSQL({ ...withoutRename(oldDef), name: names.snapshot, comment })
  }
  return `CREATE TABLE IF NOT EXISTS ${renderQualifiedName(request.database, names.snapshot)} AS ${renderQualifiedName(request.database, request.table)}\nCOMMENT ${stringLiteral(comment)};`
}

function snapshotFromDefinition(oldDef: TableDefinition): boolean {
  return engineName(oldDef.engine).startsWith('Replicated') && !replicatedPath(oldDef.engine)?.includes('{uuid}')
}

interface CutoverSql {
  validateStart: string
  createMirror: string
  insertBarrier: string
  attachSnapshot: string
  truncateSnapshot: string
  /** Empty without a cluster. */
  syncReplicas: string[]
  /** Empty without a cluster. */
  syncAfterExchange: string[]
  copy: string
  reconcile: string
  reconcileUnmirrored: string
  truncateReconcile: string
  attachReconciled: string
  notAttachedGuard: string
  verifyAfterCopy: string
  verifyBackfill: string
  validateBeforeExchange: string
  unswappedGuard: string
  validateAfterExchange: string
  swappedGuard: string
}

function createCutoverSql(input: {
  database: string
  table: string
  names: CutoverNames
  copiedLeaves: Array<{ name: string; type: string }>
  /** Declared names of the copied columns. */
  copiedColumns: string[]
  /** Every column the old definition declares. */
  oldColumns: ColumnDefinition[]
  /** The engine name of the old definition. */
  oldEngine: string
  /** The snapshot is rendered from the old definition, not created AS the table. */
  snapshotFromDefinition: boolean
  flattenNestedVersionReason: string | undefined
  key: string[]
  cluster?: string
  /** Read-only settings the layout compares, besides engine and keys. */
  readonlySettings: string[]
  /** The old table's settings as the migration expects them, index_granularity filled in. */
  oldSettings: TableDefinition['settings']
  indexGranularity: number
}): CutoverSql {
  const { database, table, names, copiedLeaves, copiedColumns, oldColumns, oldEngine, snapshotFromDefinition, flattenNestedVersionReason, key, cluster, readonlySettings, oldSettings, indexGranularity } = input
  const q = (name: string) => renderQualifiedName(database, name)
  const target = `${database}.${table}`
  const columnList = copiedLeaves.map((leaf) => quoteColumn(leaf.name)).join(', ')
  const keyList = key.map(quoteColumn).join(', ')
  const everyReplica = (query: string) => (cluster ? `clusterAllReplicas(${stringLiteral(cluster)}, view(${query}))` : `(${query})`)
  const tableCount = (name: string) => `(SELECT count() FROM system.tables WHERE database = ${stringLiteral(database)} AND name = ${stringLiteral(name)})`
  const layout = (name: string) =>
    `(SELECT any(tuple(engine, sorting_key, primary_key, partition_key${readonlySettings.length > 0 ? `, ${readonlySettingsLayoutSQL(readonlySettings, indexGranularity)}` : ''})) FROM system.tables WHERE database = ${stringLiteral(database)} AND name = ${stringLiteral(name)})`
  // The EXCHANGE guards tell the old table from the new one by layout, so the
  // old table must store the read-only settings the migration expects, or
  // the guard stops the cutover after the copy. Check before anything is
  // created: the old table stores what it was created with, and a missing
  // index_granularity is the server's default, which chkit only assumes
  // (clickhouse.indexGranularity).
  const settingsMatch = readonlySettings.length > 0
    ? `(${tableCount(table)} = 0 OR (SELECT any(${readonlySettingsLayoutSQL(readonlySettings, indexGranularity)}) FROM system.tables WHERE database = ${stringLiteral(database)} AND name = ${stringLiteral(table)}) = ${readonlySettingsExpectedSQL(readonlySettings, oldSettings)}) AS settings`
    : undefined
  const expectedSettings = readonlySettings
    .map((setting) => (oldSettings?.[setting] === undefined ? `${setting} unset` : `${setting} = ${String(oldSettings[setting])}`))
    .join(', ')
  // The snapshot holds every column the table stores, but the mirror and the
  // copy move only the columns of the old definition: a column only the server
  // has would not reach the new table, and a copied column it lacks stops the
  // mirror. Stored Nested columns must use flattened leaves.
  const literals = (values: string[]) => `[${values.map(stringLiteral).join(', ')}]`
  const leaves = oldColumns.flatMap((column) =>
    columnLeaves(column).map((leaf) => ({ ...leaf, column: column.name, stored: isStored(column) }))
  )
  const nested = oldColumns.flatMap((column) => {
    const fields = nestedFields(column)
    return fields ? [{ name: column.name, fields, stored: isStored(column) }] : []
  })
  const stored = leaves.filter((leaf) => leaf.stored)
  const leafNameMatch = `has(${literals(leaves.map((leaf) => leaf.name))}, name)`
  const declaredColumn = nested.length > 0
    ? `(${leafNameMatch} OR (has(${literals(nested.map((column) => column.name))}, name) AND startsWith(type, 'Nested(')))`
    : leafNameMatch
  const liveColumns = `FROM system.columns WHERE database = ${stringLiteral(database)} AND table = ${stringLiteral(table)}`
  const storedColumns = `${liveColumns} AND default_kind NOT IN ('ALIAS', 'EPHEMERAL')`
  const undeclaredColumns = `(SELECT countIf(NOT ${declaredColumn}) ${storedColumns}) AS undeclared_columns`
  const storedNested = nested.filter((column) => column.stored)
  const copiedNested = storedNested.filter((column) => copiedColumns.includes(column.name))
  const unflattenedNested = storedNested.length > 0
    ? `(SELECT countIf(has(${literals(storedNested.map((column) => column.name))}, name) AND startsWith(type, 'Nested(')) ${storedColumns}) AS unflattened_nested`
    : undefined
  const hasNested = copiedNested.map(
    (column) => ` AND (hasAll(groupArray(name), ${literals(column.fields.map((field) => `${column.name}.${field.name}`))}) OR countIf(name = ${stringLiteral(column.name)} AND startsWith(type, 'Nested(')) > 0)`
  )
  const plainLeaves = stored.filter((leaf) => copiedColumns.includes(leaf.column) && !copiedNested.some((column) => column.name === leaf.column))
  const declaredColumns = `(${tableCount(table)} = 0 OR (SELECT hasAll(groupArray(name), ${literals(plainLeaves.map((leaf) => leaf.name))})${hasNested.join('')} ${storedColumns})) AS declared_columns`
  // The mirror, the copy and the verify skip a column the schema declares
  // ALIAS or EPHEMERAL. If the table stores that column, its values would not
  // reach the new table, so the kinds must match too.
  const kindPairs = `[${[...leaves, ...nested].map((leaf) => `(${stringLiteral(leaf.name)}, ${leaf.stored ? 1 : 0})`).join(', ')}]`
  const columnKinds = `(SELECT countIf(${declaredColumn} AND NOT has(${kindPairs}, (name, toUInt8(default_kind NOT IN ('ALIAS', 'EPHEMERAL'))))) ${liveColumns}) AS column_kinds`
  // The snapshot takes the column types the server stores, and the copy then
  // converts each value to the new type. The verify hash does not see every
  // change: cityHash64 is the same for UInt32 and UInt64. ClickHouse stores
  // some types in another spelling (`Decimal64(2)` as `Decimal(18, 2)`), so the
  // server gives the schema's type in its stored form too. It reads the type
  // from a one-row format() table, without building a value of it:
  // defaultValueOfTypeName fails for some types before ClickHouse 26.4, such
  // as AggregateFunction(argMax, LowCardinality(String), DateTime). The row
  // omits the column, which input_format_force_null_for_omitted_fields would
  // refuse for a type that is not Nullable, and data_type_default_nullable
  // would make the type Nullable. Both are set on the outer query: format()
  // ignores them in its subquery on ClickHouse 24.9 to 26.1 (26.2 reads them).
  // toTypeName prints a named Tuple over several lines, and system.columns
  // on one: the line breaks go. A newline in an Enum label is escaped, so no
  // label changes.
  const storedType = (type: string) =>
    `replaceRegexpAll(replaceRegexpAll((SELECT toTypeName(c) FROM format(JSONEachRow, ${stringLiteral(`c ${type}`)}, '{}')), ',\\n *', ', '), '\\n *', '')`
  const typePairs = `[${stored.map((leaf) => `(${stringLiteral(leaf.name)}, ${storedType(leaf.type)})`).join(', ')}]`
  const mistypedColumns = `(SELECT countIf(has(${literals(stored.map((leaf) => leaf.name))}, name) AND NOT has(${typePairs}, (name, type))) ${storedColumns}) AS mistyped_columns`
  const storedTable = (condition: string, alias: string, settings = '') =>
    `(${tableCount(table)} = 0 OR (SELECT any(${condition}) FROM system.tables WHERE database = ${stringLiteral(database)} AND name = ${stringLiteral(table)}${settings})) AS ${alias}`
  // AS copies the table's engine, which can differ from the schema's. An
  // engine such as SummingMergeTree or ReplacingMergeTree would merge rows of
  // the snapshot away before the copy, and the EXCHANGE guard would pass, as
  // both tables have it. engine_full names it: on ObsessionDB, engine is
  // SharedMergeTree for every Shared engine, and every table is Shared.
  const storedEngine = storedTable(`extract(engine_full, ${stringLiteral(String.raw`^\w+`)}) IN (${stringLiteral(oldEngine)}, 'SharedMergeTree')`, 'stored_engine')
  // AS copies the replication path the server stores, which can differ from
  // the schema's. Without {uuid} the snapshot would register at the table's
  // own path, and ClickHouse refuses that only after the mirror exists. The
  // path is the engine's first argument: {uuid} in a key or setting does not count.
  const uuidPath = snapshotFromDefinition
    ? undefined
    : storedTable(`NOT startsWith(engine, 'Replicated') OR position(extract(engine_full, ${stringLiteral(REPLICATED_PATH_SQL_REGEX)}), '{uuid}') > 0`, 'uuid_path')
  // AS also copies the table's TTLs. A TTL merge on the snapshot could change
  // rows before the copy, and the verify would compare the changed rows on
  // both sides. The query is read with every identifier quoted, then without
  // its strings, quoted names and comments: a column named TTL is not a TTL.
  const storedTtl = snapshotFromDefinition
    ? undefined
    : storedTable(
        `NOT match(replaceRegexpAll(create_table_query, ${stringLiteral(SQL_QUOTED_REGEX)}, ' '), ${stringLiteral(String.raw`\bTTL\b`)})`,
        'no_ttl',
        " SETTINGS show_create_query_identifier_quoting_rule = 'always'"
      )
  // A snapshot rendered from the old definition always declares PRIMARY KEY.
  // Before ClickHouse 26.7 parts attach only between tables that both declare
  // it or both leave it out; 26.7 compares the key by value.
  const serverVersion = "toUInt32OrZero(splitByChar('.', version())[1]) * 100 + toUInt32OrZero(splitByChar('.', version())[2])"
  const declaredKey = snapshotFromDefinition
    ? `(${tableCount(table)} = 0 OR (SELECT any(position(engine_full, ' PRIMARY KEY ') > 0) FROM system.tables WHERE database = ${stringLiteral(database)} AND name = ${stringLiteral(table)}) OR ${serverVersion} >= 2607) AS declared_key`
    : undefined
  const flattenNestedVersion = flattenNestedVersionReason ? `(${serverVersion} >= 2501) AS flatten_nested_version` : undefined
  // Per replica: 1 when the condition holds. A guard throws unless every replica reports 1.
  const guard = (condition: string, message: string) =>
    `SELECT throwIf(countIf(ok = 0) > 0 OR count() = 0, ${stringLiteral(message)}) FROM ${everyReplica(`SELECT toUInt8(${condition}) AS ok`)}`
  const unswapped = `${tableCount(table)} = 1 AND ${tableCount(names.snapshot)} = 1 AND ${tableCount(names.shadow)} = 1 AND ${layout(table)} = ${layout(names.snapshot)} AND ${layout(names.shadow)} != ${layout(names.snapshot)}`
  const swapped = `${tableCount(names.shadow)} = 0 OR (${tableCount(names.snapshot)} = 1 AND ${layout(names.shadow)} = ${layout(names.snapshot)} AND ${layout(table)} != ${layout(names.snapshot)})`
  const unswappedGuard = guard(
    unswapped,
    `${target} no longer has its original layout next to ${names.snapshot}: the EXCHANGE may already have run. Compare both tables in system.tables before you retry; never exchange them again blindly.`
  )
  const pendingMutations = `(SELECT count() FROM system.mutations WHERE database = ${stringLiteral(database)} AND table = ${stringLiteral(table)} AND NOT is_done)`

  const settings = cluster ? '' : ' SETTINGS select_sequential_consistency = 1'
  // Hash a tuple: cityHash64 returns NULL when one of its arguments is NULL,
  // and sumIf skips NULLs, so a row with a NULL column would not be compared.
  const rowHash = `cityHash64(tuple(${copiedLeaves.map(verifyHashElement).join(', ')}))`
  const verifyQuery = [
    'SELECT count() AS bad FROM (',
    `SELECT ${keyList}, sum(src) AS snapshot_rows, sum(1 - src) AS shadow_rows, sumIf(h, src = 1) AS snapshot_hash, sumIf(h, src = 0) AS shadow_hash`,
    `FROM (SELECT ${keyList}, toUInt8(1) AS src, ${rowHash} AS h FROM ${q(names.snapshot)}`,
    `UNION ALL SELECT ${keyList}, toUInt8(0) AS src, ${rowHash} AS h FROM ${q(names.shadow)})`,
    `GROUP BY ${keyList} HAVING snapshot_rows > 0 AND (snapshot_rows != shadow_rows OR snapshot_hash != shadow_hash))`,
  ].join(' ')
  const verify = (message: string) =>
    cluster
      ? `SELECT throwIf(sum(bad) > 0, ${stringLiteral(message)}) FROM cluster(${stringLiteral(cluster)}, view(${verifyQuery}));`
      : `SELECT throwIf(bad > 0, ${stringLiteral(message)}) FROM (${verifyQuery})${settings};`

  const copy = cluster
    ? [
        `INSERT INTO FUNCTION cluster(${stringLiteral(cluster)}, ${stringLiteral(database)}, ${stringLiteral(names.shadow)}) (${columnList})`,
        `SELECT ${columnList} FROM cluster(${stringLiteral(cluster)}, ${stringLiteral(database)}, ${stringLiteral(names.snapshot)})`,
        `WHERE (${keyList}) NOT IN (SELECT ${keyList} FROM ${q(names.shadow)})`,
        'SETTINGS parallel_distributed_insert_select = 2, insert_deduplicate = 0;',
      ].join('\n')
    : [
        `INSERT INTO ${q(names.shadow)} (${columnList})`,
        `SELECT ${columnList} FROM ${q(names.snapshot)}`,
        `WHERE (${keyList}) NOT IN (SELECT ${keyList} FROM ${q(names.shadow)})`,
        'SETTINGS insert_deduplicate = 0, select_sequential_consistency = 1;',
      ].join('\n')

  // Keys of the old table that the new one lacks, held once or more than once
  // by the old table. GROUP BY spills to disk on a large table; the IN set
  // only holds the few rows left behind.
  const missingKeys = (copies: '= 1' | '> 1') =>
    `SELECT ${keyList} FROM (SELECT ${keyList}, toUInt8(1) AS old FROM ${q(names.shadow)} UNION ALL SELECT ${keyList}, toUInt8(0) AS old FROM ${q(table)}) GROUP BY ${keyList} HAVING min(old) = 1 AND sum(old) ${copies}`
  const copyMissing = (into: string, copies: '= 1' | '> 1') =>
    cluster
      ? [
          `INSERT INTO FUNCTION cluster(${stringLiteral(cluster)}, ${stringLiteral(database)}, ${stringLiteral(into)}) (${columnList})`,
          `SELECT ${columnList} FROM cluster(${stringLiteral(cluster)}, ${stringLiteral(database)}, ${stringLiteral(names.shadow)})`,
          `WHERE (${keyList}) IN (${missingKeys(copies)})`,
          `LIMIT 1 BY ${keyList}`,
          'SETTINGS parallel_distributed_insert_select = 2, insert_deduplicate = 0;',
        ].join('\n')
      : [
          `INSERT INTO ${q(into)} (${columnList})`,
          `SELECT ${columnList} FROM ${q(names.shadow)}`,
          `WHERE (${keyList}) IN (${missingKeys(copies)})`,
          `LIMIT 1 BY ${keyList}`,
          'SETTINGS insert_deduplicate = 0, select_sequential_consistency = 1;',
        ].join('\n')
  const reconcile = copyMissing(names.reconcile, '> 1')
  const reconcileUnmirrored = copyMissing(table, '= 1')
  const attachedKeys = `SELECT count() AS attached FROM ${q(table)} WHERE (${keyList}) IN (SELECT ${keyList} FROM ${q(names.reconcile)})`
  const notAttachedGuard = cluster
    ? `SELECT throwIf(sum(attached) > 0, ${stringLiteral(`Rows of ${names.reconcile} are already in ${target}: the ATTACH may already have run. Inspect before you retry.`)}) FROM cluster(${stringLiteral(cluster)}, view(${attachedKeys}))`
    : `SELECT throwIf(attached > 0, ${stringLiteral(`Rows of ${names.reconcile} are already in ${target}: the ATTACH may already have run. Inspect before you retry.`)}) FROM (${attachedKeys}) SETTINGS select_sequential_consistency = 1`

  return {
    validateStart: [
      'SELECT',
      `  throwIf(min(supported_version) = 0, ${stringLiteral("A cutover needs ClickHouse 24.9 or later on every replica: an older server cannot attach the table's parts to the snapshot (ATTACH PARTITION ALL FROM). Nothing was created or copied.")}),`,
      `  throwIf(min(atomic) = 0, ${stringLiteral(`Database ${database} must use the Atomic or Replicated engine: EXCHANGE TABLES needs it.`)}),`,
      `  throwIf(min(present) = 0, ${stringLiteral(`Table ${target} does not exist.`)}),`,
      `  throwIf(min(stored_engine) = 0, ${stringLiteral(`${target} does not use the engine the schema declares (${oldEngine}). The cutover's snapshot, created AS the table, would take its engine, and an engine such as SummingMergeTree or ReplacingMergeTree merges rows away before they are copied. Nothing was created or copied. Run chkit drift, change the schema to match the table, and generate the cutover again.`)}),`,
      ...(unflattenedNested
        ? [`  throwIf(max(unflattened_nested) > 0, ${stringLiteral(`${target} stores a Nested column as one column (created with flatten_nested = 0). The cutover creates the new table with flatten_nested = 1, which stores each field as its own Array column, so writers that insert the Nested column would fail after the swap. Nothing was created or copied. A cutover supports only Nested columns stored flattened.`)}),`]
        : []),
      ...(flattenNestedVersion
        ? [`  throwIf(min(flatten_nested_version) = 0, ${stringLiteral(`${target}: ${flattenNestedVersionReason}, which ClickHouse accepts in CREATE TABLE from version 25.1. Nothing was created or copied. Upgrade ClickHouse, or cut the table over by hand.`)}),`]
        : []),
      `  throwIf(max(undeclared_columns) > 0, ${stringLiteral(`${target} stores a column that the schema does not declare, so its values would not reach the new table. Nothing was created or copied. Run chkit drift, change the schema to match the table, and generate the cutover again.`)}),`,
      `  throwIf(min(declared_columns) = 0, ${stringLiteral(`${target} lacks a column that the schema declares, so the mirror cannot read it. Nothing was created or copied. Run chkit drift, change the schema to match the table, and generate the cutover again.`)}),`,
      `  throwIf(max(column_kinds) > 0, ${stringLiteral(`${target} stores a column that the schema declares ALIAS or EPHEMERAL, or computes a column that the schema stores, so the cutover would not copy its values. Nothing was created or copied. Run chkit drift, change the schema to match the table, and generate the cutover again.`)}),`,
      `  throwIf(max(mistyped_columns) > 0, ${stringLiteral(`${target} stores a column with another type than the schema declares, so the copy would convert its values. Nothing was created or copied. Run chkit drift, change the schema to match the table, and generate the cutover again.`)}),`,
      ...(uuidPath
        ? [
            `  throwIf(min(uuid_path) = 0, ${stringLiteral(`The replication path that ${target} stores has no {uuid}, so a snapshot created AS the table would register at the same path. Nothing was created or copied. Set the replication path in the schema to the one the table was created with, and generate the cutover again.`)}),`,
          ]
        : []),
      ...(storedTtl
        ? [
            `  throwIf(min(no_ttl) = 0, ${stringLiteral(`${target} has a TTL, and the cutover's snapshot, created AS the table, would keep it: a TTL merge could change rows before they are copied. Nothing was created or copied. Remove the TTL from the table for the cutover and add it back in a separate migration.`)}),`,
          ]
        : []),
      ...(declaredKey
        ? [
            `  throwIf(min(declared_key) = 0, ${stringLiteral(`${target} was created without PRIMARY KEY. Its replication path in the schema has no {uuid}, so the cutover's snapshot is created from the schema with PRIMARY KEY, and before ClickHouse 26.7 the table's parts do not attach to it. Nothing was created or copied. Recreate the table with PRIMARY KEY, or cut it over by hand: see "When a cutover does not fit" at https://chkit.obsessiondb.com/cli/generate/#when-a-cutover-does-not-fit.`)}),`,
          ]
        : []),
      `  throwIf(max(leftovers) > 0, ${stringLiteral(`Objects of an earlier attempt of this cutover exist (${names.shadow}, ${names.mirror}, ${names.snapshot} or ${names.reconcile}). If the tables were already swapped, ${names.shadow} is the pre-cutover table and may hold rows not yet reconciled into ${table}: do not drop it. Inspect them before you run the migration again.`)}),`,
      `  throwIf(max(mutations) > 0, ${stringLiteral(`${target} has unfinished mutations. Wait for them to finish: rows they change would not reach the new table.`)})${settingsMatch ? ',' : ''}`,
      ...(settingsMatch
        ? [
            `  throwIf(min(settings) = 0, ${stringLiteral(`${target} does not store the read-only settings this migration expects (${expectedSettings}), so the cutover would stop at the EXCHANGE. Nothing was created or copied. A table that does not declare index_granularity stores the server's MergeTree default, which chkit takes as ${indexGranularity}: check it with SELECT value FROM system.merge_tree_settings WHERE name = 'index_granularity', set clickhouse.indexGranularity to it, run chkit drift, and generate the cutover again.`)})`,
          ]
        : []),
      // Apply strict settings to the outer query so inherited settings cannot
      // skip a replica, serve a cached pass, or return a partial result (#866).
      `FROM ${everyReplica(
        [
          // Both snapshot paths use ATTACH PARTITION ALL FROM, which needs ClickHouse 24.9.
          `SELECT ${serverVersion} >= 2409 AS supported_version,`,
          `(SELECT count() FROM system.databases WHERE name = ${stringLiteral(database)} AND engine IN ('Atomic', 'Replicated')) AS atomic,`,
          `${tableCount(table)} AS present,`,
          `${storedEngine},`,
          ...(unflattenedNested ? [`${unflattenedNested},`] : []),
          ...(flattenNestedVersion ? [`${flattenNestedVersion},`] : []),
          `${undeclaredColumns},`,
          `${declaredColumns},`,
          `${columnKinds},`,
          `${mistypedColumns},`,
          ...(uuidPath ? [`${uuidPath},`] : []),
          ...(storedTtl ? [`${storedTtl},`] : []),
          ...(declaredKey ? [`${declaredKey},`] : []),
          `${tableCount(names.shadow)} + ${tableCount(names.mirror)} + ${tableCount(names.snapshot)} + ${tableCount(names.reconcile)} AS leftovers,`,
          `${pendingMutations} AS mutations${settingsMatch ? ',' : ''}`,
          ...(settingsMatch ? [settingsMatch] : []),
        ].join(' ')
      )} SETTINGS ${STRICT_READ_SETTINGS}, input_format_force_null_for_omitted_fields = 0, data_type_default_nullable = 0;`,
    ].join('\n'),
    createMirror: `CREATE MATERIALIZED VIEW IF NOT EXISTS ${q(names.mirror)} TO ${q(names.shadow)} AS\nSELECT ${columnList} FROM ${q(table)};`,
    insertBarrier: "SELECT query_id FROM system.processes WHERE query_kind IN ('Insert', 'AsyncInsertFlush');",
    attachSnapshot: `ALTER TABLE ${q(names.snapshot)} ATTACH PARTITION ALL FROM ${q(table)};`,
    truncateSnapshot: `TRUNCATE TABLE IF EXISTS ${q(names.snapshot)} SYNC`,
    reconcile,
    reconcileUnmirrored,
    truncateReconcile: `TRUNCATE TABLE IF EXISTS ${q(names.reconcile)} SYNC`,
    attachReconciled: `ALTER TABLE ${q(table)} ATTACH PARTITION ALL FROM ${q(names.reconcile)};`,
    notAttachedGuard,
    syncAfterExchange: cluster
      ? [names.shadow, table].map((name) => `SYSTEM SYNC REPLICA ON CLUSTER ${stringLiteral(cluster)} ${q(name)} LIGHTWEIGHT;`)
      : [],
    syncReplicas: cluster
      ? [names.snapshot, names.shadow].map((name) => `SYSTEM SYNC REPLICA ON CLUSTER ${stringLiteral(cluster)} ${q(name)} LIGHTWEIGHT;`)
      : [],
    copy,
    verifyAfterCopy: verify(`The copy into ${database}.${names.shadow} does not match ${names.snapshot}: a key was inserted again or the table was mutated during the cutover. The table was not swapped.`),
    verifyBackfill: verify(
      `${database}.${names.shadow} does not hold the rows of ${names.snapshot} yet. Copy them with: chkit plugin backfill plan --cutover ${target} (then run or submit the plan), and run chkit migrate --apply again.`
    ),
    validateBeforeExchange: `${unswappedGuard};`,
    unswappedGuard,
    validateAfterExchange: `${guard(
      `${tableCount(names.shadow)} = 1 AND ${tableCount(names.snapshot)} = 1 AND ${layout(names.shadow)} = ${layout(names.snapshot)} AND ${layout(table)} != ${layout(names.snapshot)}`,
      `${target} does not have its new layout on every replica after the EXCHANGE. Inspect both tables before you continue.`
    )};`,
    swappedGuard: guard(
      swapped,
      `${database}.${names.shadow} is not the pre-cutover table on every replica, so it is not dropped. Inspect both tables before you retry.`
    ),
  }
}

function assertCutoverSupported(input: {
  oldDef: TableDefinition
  newDef: TableDefinition
  inputColumns: ColumnDefinition[]
  request: CutoverRequest
  options: CutoverOptions
  definitions: SchemaDefinition[]
  names: CutoverNames
}): string[] {
  const { oldDef, newDef, inputColumns, request, options, definitions, names } = input
  const target = `${request.database}.${request.table}`
  const problems: string[] = []

  for (const def of [oldDef, newDef]) {
    const engine = engineName(def.engine)
    if (!PLAIN_MERGE_TREE_ENGINES.has(engine)) {
      problems.push(
        `engine ${def.engine} is not supported: a cutover covers MergeTree, ReplicatedMergeTree and SharedMergeTree tables, whose rows are never merged away, so the copy can be verified row by row.`
      )
    } else if (options.cluster && engine === 'MergeTree') {
      problems.push(
        `engine ${def.engine} with clickhouse.cluster: each node would hold its own data. Use ReplicatedMergeTree so one replica per shard can copy it.`
      )
    }
    const path = replicatedPath(def.engine)
    if (path !== undefined && !path.includes('{uuid}') && !path.includes('{table}')) {
      problems.push(
        `the replication path ${path} names no {table} or {uuid} macro, so the shadow table would register at the same path as ${target}.`
      )
    }
    if (def.uniqueKey && def.uniqueKey.length > 0) problems.push('a UNIQUE KEY table cannot be cut over.')
    if (!options.cluster && engine.startsWith('Replicated')) {
      problems.push(
        `engine ${def.engine} without clickhouse.cluster: the shadow table would exist on one replica only. Set clickhouse.cluster so every statement runs ON CLUSTER.`
      )
    }
    if (def.ttl) {
      problems.push(
        `TTL ${def.ttl} deletes rows in the background, at different times in the old and the new table, so the copy cannot be verified and the reconcile would insert expired rows again. Remove the TTL for the cutover and add it back in a separate migration.`
      )
    }
  }
  if ([oldDef, newDef].some((def) => setsFlattenNested(def) && hasNestedColumns(def))) {
    problems.push('settings.flatten_nested is set on a table with Nested columns: the cutover creates its tables with flatten_nested = 1.')
  }

  if (newDef.renamedFrom) {
    problems.push('the table is also renamed. Rename it in a separate migration.')
  }
  for (const column of newDef.columns) {
    if (column.renamedFrom) {
      problems.push(
        `column ${column.renamedFrom} is renamed to ${column.name}: the copy matches columns by name and would leave ${column.name} empty. Rename the column in a separate migration.`
      )
    }
  }
  const oldChecks = new Set((oldDef.constraints ?? []).flatMap((constraint) => (constraint.check ? [`${constraint.name}:${constraint.check}`] : [])))
  for (const constraint of newDef.constraints ?? []) {
    if (constraint.check && !oldChecks.has(`${constraint.name}:${constraint.check}`)) {
      problems.push(
        `CHECK constraint ${constraint.name} is new: rows the old table accepts would fail the mirror, and with it the writers' INSERTs. Add the constraint in a separate migration.`
      )
    }
  }

  const readonlySettings = (def: TableDefinition) => readonlySettingsFingerprint(def.settings)
  const layoutChanged =
    engineName(oldDef.engine) !== engineName(newDef.engine) ||
    keyFingerprint(oldDef, oldDef.orderBy) !== keyFingerprint(newDef, newDef.orderBy) ||
    keyFingerprint(oldDef, oldDef.primaryKey) !== keyFingerprint(newDef, newDef.primaryKey) ||
    (oldDef.partitionBy ?? '') !== (newDef.partitionBy ?? '') ||
    readonlySettings(oldDef) !== readonlySettings(newDef)
  if (!layoutChanged) {
    problems.push(
      'only the engine arguments change. The cutover tells the old table from the new one by engine name, sorting key, primary key, partition key and read-only settings (such as index_granularity), so at least one of them must change.'
    )
  }

  // Canonicalization removes an explicit DEFAULT kind.
  const defaultedNested = new Set(inputColumns
    .filter((column) => (column.defaultKind !== undefined || column.default !== undefined) && isNestedType(column.type))
    .map((column) => column.name.trim()))
  for (const name of defaultedNested) {
    problems.push(`column ${name} is Nested with a DEFAULT, MATERIALIZED, ALIAS or EPHEMERAL expression; a cutover copies only plain Nested columns.`)
  }

  const unreadableNested = new Set([...oldDef.columns, ...newDef.columns]
    .filter((column) => isNestedType(column.type) && nestedFields(column) === undefined)
    .map((column) => column.name))
  for (const name of unreadableNested) {
    problems.push(`column ${name} is Nested, but chkit cannot read its fields, so the mirror could not list its columns.`)
  }

  const columns = copiedColumns(oldDef, newDef, problems)
  const oldStored = oldDef.columns.filter(isStored)
  const oldLeafOwners = new Map(oldStored.flatMap((column) => columnLeaves(column).map((leaf) => [leaf.name, column.name] as const)))
  const copiedLeaves = new Set(oldStored.filter((column) => columns.includes(column.name)).flatMap((column) => columnLeaves(column).map((leaf) => leaf.name)))
  for (const column of newDef.columns.filter(isInsertable)) {
    for (const { name } of columnLeaves(column)) {
      const oldOwner = oldLeafOwners.get(name)
      if (oldOwner !== undefined && oldOwner !== column.name && !copiedLeaves.has(name)) {
        problems.push(`column ${name} is stored in both the old and the new table, but declared differently, so the cutover would not copy it. Declare it the same way in both.`)
      }
    }
  }
  const oldColumns = new Map(oldDef.columns.map((column) => [column.name, column]))
  for (const name of request.key) {
    const column = oldColumns.get(name)
    if (!column) {
      problems.push(`key column ${name} does not exist in ${target}.`)
      continue
    }
    if (isNestedType(column.type)) {
      problems.push(`key column ${name} is Nested; a key must be a column whose values identify a row.`)
      continue
    }
    if (!columns.includes(name)) {
      problems.push(`key column ${name} must be a stored column of both the old and the new table.`)
      continue
    }
    if (column.nullable || isNullableType(column.type)) {
      problems.push(`key column ${name} is Nullable; NOT IN never matches NULL, so such rows could not be told apart.`)
    }
  }

  for (const def of definitions) {
    if (options.oldTable === 'keep' && def.kind === 'table' && def.database === request.database && def.name === names.previous) {
      problems.push(
        `${request.database}.${names.previous} already exists in the schema; the old table is kept under that name. Drop it first (chkit generate --drop-retained ${request.database}.${names.previous}) or use --cutover-old drop.`
      )
    }
    if (def.kind === 'table' && isBufferInto(def.engine, request)) {
      problems.push(
        `Buffer table ${def.database}.${def.name} flushes into ${target} from a background thread, which the insert barrier cannot see. Drop it for the cutover and recreate it afterwards.`
      )
    }
    if (def.kind !== 'materialized_view' || def.to.database !== request.database || def.to.name !== request.table) continue
    if (def.refresh) {
      problems.push(
        `refreshable materialized view ${def.database}.${def.name} writes into ${target} outside any INSERT query, which the cutover cannot follow. Drop it for the cutover and recreate it afterwards.`
      )
      continue
    }
    const source = streamingSource(def.as, definitions, def.database)
    if (source) {
      problems.push(
        `materialized view ${def.database}.${def.name} feeds ${target} from the ${source} table, whose consumer is invisible to the insert barrier. Detach the consumer view for the cutover and attach it afterwards.`
      )
    }
  }

  if (options.copy === 'backfill' && options.cluster) {
    problems.push(
      '--cutover-copy backfill is not supported with clickhouse.cluster: the backfill plugin plans chunks from one node. Use --cutover-copy migration, which copies on every shard.'
    )
  }

  if (problems.length > 0) {
    throw new ChxValidationError(
      problems.map((problem) => ({
        code: 'cutover_unsupported' as const,
        kind: 'table' as const,
        database: request.database,
        name: request.table,
        message: `Cannot cut over ${target}: ${problem}`,
      }))
    )
  }
  return columns
}

/**
 * The columns the mirror and the copy write: stored in the old table
 * (ordinary, DEFAULT or MATERIALIZED) and insertable in the new one (ordinary
 * or DEFAULT). A column in both with a different type is refused; change it in
 * a separate migration.
 */
function copiedColumns(oldDef: TableDefinition, newDef: TableDefinition, problems: string[]): string[] {
  const newColumns = new Map(newDef.columns.map((column) => [column.name, column]))
  const columns: string[] = []
  for (const oldColumn of oldDef.columns) {
    const newColumn = newColumns.get(oldColumn.name)
    if (!newColumn) continue
    if (!isStored(oldColumn) || !isInsertable(newColumn)) continue
    if (columnTypeFingerprint(oldColumn) !== columnTypeFingerprint(newColumn)) {
      problems.push(
        `column ${oldColumn.name} changes type (${renderColumnType(oldColumn)} to ${renderColumnType(newColumn)}). Change column types in a separate migration.`
      )
      continue
    }
    columns.push(oldColumn.name)
  }
  return columns
}

/**
 * Whether a column type is `Nullable(T)` or `LowCardinality(Nullable(T))`.
 * ClickHouse skips comments and Unicode whitespace, and reads type names quoted
 * in backticks, double quotes or `“…”`, so a type with a comment before
 * `Nullable` or `` `Nullable`(UInt64) `` is Nullable too (#699). The shared
 * lexer reads Unicode whitespace and `“`, `”` as punctuation, so they are
 * handled here. Type names are case-sensitive.
 */
// One character ClickHouse skips as whitespace (skipWhitespacesUTF8): JavaScript's
// \s plus the ones it lacks. A character only JavaScript reads as whitespace makes
// a type ClickHouse rejects anyway.
const CLICKHOUSE_SPACE = /^[\s\u0085\u180e\u200b-\u200d\u2060]$/

function isNullableType(type: string): boolean {
  const tokens = typeTokens(type)
  const isOpen = (index: number) => tokens[index]?.kind === 'punctuation' && tokens[index]?.text === '('
  let [name, next] = typeNameAt(tokens, 0)
  if (name === 'LowCardinality' && isOpen(next)) [name, next] = typeNameAt(tokens, next + 1)
  return name === 'Nullable' && isOpen(next)
}

/** Types whose RowBinary depends on output settings and on how parts store their paths. */
const SETTING_DEPENDENT_TYPES = new Set(['json', 'object', 'dynamic', 'variant'])

/** Aggregate functions, with their combinators, whose state is a hash table. */
const HASH_TABLE_STATE = /^(?:uniq(?!UpTo)|groupUniqArray|topK|approx_top|entropy|cramersV|theilsU|contingency|sparkbar|(?:quantiles?|median)(?:(?:Exact|Interpolated)Weighted|BFloat16|PrometheusHistogram))|Map|Distinct/

/**
 * How the verify hashes a column. The tuple hash throws on NULL before
 * ClickHouse 25.3 and hashes AggregateFunction states differently per table
 * before 25.11, so those columns are hashed as RowBinary: a NULL has its own
 * flag byte and a state its serialized bytes. RowBinary has no type tags, so
 * the stored type goes beside it: a profile can create the shadow with another
 * type (data_type_default_nullable).
 *
 * A copy or a merge can write a hash-table state in another order, on every
 * version. Its bytes are hashed one by one and added up, which ignores the
 * order but cannot tell apart two states made of the same bytes. Every other
 * column is compared exactly.
 */
function verifyHashElement(leaf: { name: string; type: string }): string {
  const column = quoteColumn(leaf.name)
  const tokens = typeTokens(leaf.type)
  // A name before another name is a Tuple field, not a type.
  const types = tokens.flatMap((_, index) => {
    const [name, next] = typeNameAt(tokens, index)
    const after = tokens[next]?.text
    return name !== undefined && (after === undefined || ['(', ')', ','].includes(after)) ? [name] : []
  })
  if (types.some((name) => SETTING_DEPENDENT_TYPES.has(name.toLowerCase()))) return column
  if (!types.some((name) => name === 'Nullable' || name === 'AggregateFunction')) return column
  const bytes = `formatRow('RowBinary', ${column})`
  return `toTypeName(${column}), ${isHashTableState(tokens) ? `arraySum(x -> cityHash64(x), splitByString('', ${bytes}))` : bytes}`
}

function isHashTableState(tokens: SQLToken[]): boolean {
  const [type, open] = typeNameAt(tokens, 0)
  // A stored state can name its version first: AggregateFunction(1, sumMap, ...).
  const [name] = typeNameAt(tokens, tokens[open + 1]?.kind === 'number' ? open + 3 : open + 1)
  return type === 'AggregateFunction' && name !== undefined && HASH_TABLE_STATE.test(name)
}

function typeTokens(type: string): SQLToken[] {
  return tokenizeSQL(type).filter((token) => !isTrivia(token) && !CLICKHOUSE_SPACE.test(token.text))
}

function typeNameAt(tokens: SQLToken[], index: number): [string | undefined, number] {
  const token = tokens[index]
  if (token === undefined) return [undefined, index]
  if (token.text === '\u201c' && tokens[index + 2]?.text === '\u201d') {
    const inner = tokens[index + 1]
    return [inner?.kind === 'identifier' ? inner.text : undefined, index + 3]
  }
  return [identifierName(token), index + 1]
}

function isStored(column: ColumnDefinition): boolean {
  return column.defaultKind !== 'ALIAS' && column.defaultKind !== 'EPHEMERAL'
}

function isInsertable(column: ColumnDefinition): boolean {
  return column.defaultKind === undefined || column.defaultKind === 'DEFAULT'
}

/** The first argument of a Replicated*MergeTree engine with explicit arguments. */
/** The first argument of a stored Replicated*MergeTree engine: its replication path. */
const REPLICATED_PATH_SQL_REGEX = String.raw`^Replicated\w*MergeTree\(\s*'((?:[^'\\]|\\.)*)'`

/** A string, quoted name or comment in a query ClickHouse stores. */
const SQL_QUOTED_REGEX = String.raw`'(?:[^'\\]|\\.)*'|\`(?:[^\`\\]|\\.)*\`|"(?:[^"\\]|\\.)*"|--[^\n]*|/\*[\s\S]*?\*/`

/**
 * The columns ClickHouse stores for a declared column, with their types. With
 * the default flatten_nested = 1, `n Nested(x T)` is stored as `n.x Array(T)`.
 */
function columnLeaves(column: ColumnDefinition): Array<{ name: string; type: string }> {
  const fields = nestedFields(column)
  if (fields === undefined) return [{ name: column.name, type: renderColumnType(column) }]
  return fields.map((field) => ({ name: `${column.name}.${field.name}`, type: `Array(${field.type})` }))
}

function nestedOpen(tokens: SQLToken[]): SQLToken | undefined {
  const [name, next] = typeNameAt(tokens, 0)
  const open = tokens[next]
  return name === 'Nested' && open?.kind === 'punctuation' && open.text === '(' ? open : undefined
}

function isNestedType(type: string): boolean {
  return nestedOpen(typeTokens(type)) !== undefined
}

// Settings keys are rendered verbatim. Read a single name as ClickHouse does,
// including quoted escapes and ignoring surrounding whitespace and comments.
function setsFlattenNested(def: TableDefinition): boolean {
  return Object.keys(def.settings ?? {}).some((key) => {
    const tokens = typeTokens(key)
    const [name, next] = typeNameAt(tokens, 0)
    return name === 'flatten_nested' && next === tokens.length
  })
}

function hasNestedColumns(def: TableDefinition): boolean {
  return def.columns.some((column) => isNestedType(column.type))
}

function flattenNestedVersionReasonFor(oldDef: TableDefinition, newDef: TableDefinition, snapshotFromSchema: boolean): string | undefined {
  if (hasNestedColumns(newDef) || (snapshotFromSchema && hasNestedColumns(oldDef))) {
    return 'the cutover of a table with Nested columns creates its tables with flatten_nested = 1'
  }
  if (setsFlattenNested(newDef) || (snapshotFromSchema && setsFlattenNested(oldDef))) {
    return 'the schema sets flatten_nested, and the cutover creates its tables with that setting'
  }
  return undefined
}

/** The fields of a `Nested(...)` column, or undefined for another type or a field chkit cannot read. */
export function nestedFields(column: ColumnDefinition): Array<{ name: string; type: string }> | undefined {
  const tokens = typeTokens(column.type)
  const open = nestedOpen(tokens)
  const close = tokens.at(-1)
  if (!open || close?.kind !== 'punctuation' || close.text !== ')') return undefined
  if (tokenizeSQL(column.type.slice(close.end)).some((token) => token.kind === 'line_comment' || !token.terminated)) return undefined
  const body = column.type.slice(open.end, close.start)
  const fields: Array<{ name: string; type: string }> = []
  for (const field of splitTopLevelComma(body)) {
    const token = tokenizeSQL(field).find((candidate) => !isTrivia(candidate) && !CLICKHOUSE_SPACE.test(candidate.text))
    const name = token ? identifierName(token) : undefined
    if (!token || name === undefined) return undefined
    fields.push({ name, type: field.slice(token.end).trim() })
  }
  return fields.length > 0 ? fields : undefined
}

function replicatedPath(engine: string): string | undefined {
  if (!engineName(engine).startsWith('Replicated')) return undefined
  const match = /^\s*\w+\s*\(\s*'((?:[^'\\]|\\.)*)'/.exec(engine)
  return match?.[1]
}

/**
 * The streaming table a materialized view's query reads, directly or through
 * tables that other materialized views fill from one (Kafka -> Null -> view).
 */
function streamingSource(
  query: string,
  definitions: SchemaDefinition[],
  defaultDatabase: string,
  visited: Set<string> = new Set(),
): string | undefined {
  for (const def of definitions) {
    if (def.kind !== 'table' || !readsTable(query, def, defaultDatabase)) continue
    if (STREAMING_ENGINES.has(engineName(def.engine)) || isKafkaEngine(def.engine)) {
      return `${def.database}.${def.name} (${engineName(def.engine)})`
    }
    const key = `${def.database}.${def.name}`
    if (visited.has(key)) continue
    visited.add(key)
    for (const feeder of definitions) {
      if (feeder.kind !== 'materialized_view' || feeder.to.database !== def.database || feeder.to.name !== def.name) continue
      const source = streamingSource(feeder.as, definitions, feeder.database, visited)
      if (source) return source
    }
  }
  return undefined
}

/** Whether a view's query reads `table`, qualified or (in its own database) bare. */
export function readsTable(query: string, table: { database: string; name: string }, defaultDatabase: string): boolean {
  const def = table
  const qualified = new RegExp(`\\b${escapeRegex(def.database)}\\s*\\.\\s*\`?${escapeRegex(def.name)}\\b`)
  const bare = def.database === defaultDatabase ? new RegExp(`\\bFROM\\s+\`?${escapeRegex(def.name)}\\b`, 'i') : undefined
  return qualified.test(query) || (bare?.test(query) ?? false)
}

/** A `Buffer(database, table, ...)` engine that flushes into the cutover table. */
function isBufferInto(engine: string, request: CutoverRequest): boolean {
  if (engineName(engine) !== 'Buffer') return false
  // Split instead of matching with a regex: the arguments are user input.
  const args = engine.slice(engine.indexOf('(') + 1).split(',')
  // database, table, then the flush settings
  if (args.length < 3) return false
  return unquoteArgument(args[0] ?? '') === request.database && unquoteArgument(args[1] ?? '') === request.table
}

function unquoteArgument(value: string): string {
  return value.trim().replace(/^['"`]|['"`]$/g, '')
}

function canonicalTable(def: TableDefinition, indexGranularity: number): TableDefinition {
  const canonical = canonicalizeDefinition(def, { indexGranularity })
  if (canonical.kind !== 'table') throw new Error(`Expected a table definition for ${definitionKey(def)}.`)
  const columns = canonical.columns.map((column) =>
    isNestedType(column.type) ? { ...column, type: withPlainQuotes(column.type) } : column
  )
  return { ...canonical, columns }
}

/**
 * A type with its “names” in backticks and its ‘strings’ in single quotes, the
 * quotes chkit's SQL readers and the migration splitter know. ClickHouse reads
 * a curly-quoted text verbatim, without escapes, up to the first closing quote.
 */
function withPlainQuotes(type: string): string {
  let out = ''
  let rest = type
  for (;;) {
    const open = firstCurlyQuote(rest)
    const close = open ? rest.indexOf(open.text === '“' ? '”' : '’', open.end) : -1
    if (!open || close === -1) return out + rest
    const text = rest.slice(open.end, close)
    out += rest.slice(0, open.start)
    // A space keeps two quoted parts apart: `x``UInt8` would read as one name.
    if (out.endsWith('`')) out += ' '
    out += open.text === '“' ? quoteColumn(text) : stringLiteral(text)
    rest = rest.slice(close + 1)
    if (rest.startsWith('`')) out += ' '
  }
}

function firstCurlyQuote(sql: string): SQLToken | undefined {
  for (const token of sqlTokens(sql)) {
    if (token.text === '“' || token.text === '‘') return token
  }
  return undefined
}

function withoutRename(def: TableDefinition): TableDefinition {
  const { renamedFrom: _renamedFrom, retainedBy: _retainedBy, ...rest } = def
  return rest
}

function quoteColumn(name: string): string {
  return `\`${name.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``
}

function stringLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
