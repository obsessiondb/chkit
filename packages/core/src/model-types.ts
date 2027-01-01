import type { z } from 'zod'

import type { SQLFragment } from './sql-tag.js'
import type { Logger } from './logger.js'

export type PrimitiveColumnType =
  | 'String'
  | 'UInt8'
  | 'UInt16'
  | 'UInt32'
  | 'UInt64'
  | 'UInt128'
  | 'UInt256'
  | 'Int8'
  | 'Int16'
  | 'Int32'
  | 'Int64'
  | 'Int128'
  | 'Int256'
  | 'Float32'
  | 'Float64'
  | 'Bool'
  | 'Boolean'
  | 'Date'
  | 'DateTime'
  | 'DateTime64'

/** Level defaults to 9 for LZ4HC and 1 for ZSTD (at most 22; negative is faster). `windowLog` is 10–31. */
export type GeneralColumnCodec =
  | { kind: 'NONE' | 'LZ4' | 'Default' }
  | { kind: 'LZ4HC'; level?: number }
  | { kind: 'ZSTD'; level?: number; windowLog?: number }

/** `Delta` and `GCD` need a compression codec in the chain; `ALP` needs `allow_experimental_codecs = 1`. `size` defaults to the byte width of the column's values. */
export type PreprocessingColumnCodec =
  | { kind: 'Delta' | 'Gorilla'; size?: 1 | 2 | 4 | 8 }
  | {
      kind: 'DoubleDelta'
      /** Rendered when set; ClickHouse retains it only in verbatim chains. */
      size?: 1 | 2 | 4 | 8
    }
  | { kind: 'GCD' | 'ALP' }
  | { kind: 'T64'; mode?: 'byte' | 'bit' }
  /** `level` 1–28 (default 12). ClickHouse retains `floatSize` only in verbatim chains. */
  | { kind: 'FPC'; level?: number; floatSize?: 4 | 8 }

/** Rendered unchanged, e.g. for encryption codecs. */
export interface RawColumnCodec {
  kind: 'raw'
  expression: string
}

export type ColumnCodec = GeneralColumnCodec | PreprocessingColumnCodec | RawColumnCodec

/** A chain holds at most one general codec, and only encryption codecs may follow it. */
export type ColumnCodecSpec = ColumnCodec | ColumnCodec[]

export type ColumnDefaultKind = 'DEFAULT' | 'MATERIALIZED' | 'ALIAS' | 'EPHEMERAL'

/** SQL rendered unquoted, without its comments. */
export interface SQLExpression {
  expression: string
}

export type ColumnDefaultValue = string | number | boolean | SQLExpression

export interface ColumnDefinition {
  name: string
  type: PrimitiveColumnType | string
  renamedFrom?: string
  nullable?: boolean
  /** A string is always a literal; write SQL as `{ expression: 'now64(3)' }`. `'fn:now64(3)'` is the legacy spelling. */
  default?: ColumnDefaultValue
  /** Defaults to `DEFAULT`. */
  defaultKind?: ColumnDefaultKind
  comment?: string
  codec?: ColumnCodecSpec
  /** After it, a merge resets the value to the column's default and keeps the row, e.g. `'ts + INTERVAL 1 DAY'`. */
  ttl?: string
}

interface SkipIndexBase {
  name: string
  expression: string
  granularity: number
}

/** ClickHouse ignores granularity and uses one index per part. */
export interface TextSkipIndex extends Omit<SkipIndexBase, 'granularity'> {
  type: 'text'
  /** SQL tokenizer, e.g. splitByNonAlpha or splitByString(['  ', ';']). */
  tokenizer: string
  granularity?: number
  preprocessor?: string
  postprocessor?: string
  supportPhraseSearch?: boolean
  dictionaryBlockSize?: number
  dictionaryBlockFrontcodingCompression?: boolean
  postingListBlockSize?: number
  postingListCodec?: 'none' | 'bitpacking'
}

/** `dimensions` is required from ClickHouse 25.4 and rejected before it. Set all three tuning fields or none. Granularity defaults to 100000000 (one index per part). */
export interface VectorSimilaritySkipIndex extends Omit<SkipIndexBase, 'granularity'> {
  type: 'vector_similarity'
  method: 'hnsw'
  /** `dotProduct` requires ClickHouse 26.4+. */
  distanceFunction: 'L2Distance' | 'cosineDistance' | 'dotProduct'
  dimensions?: number
  /** `b1` (binary) requires ClickHouse 25.8+, `cosineDistance` and dimensions divisible by 8. */
  quantization?: 'f64' | 'f32' | 'f16' | 'bf16' | 'i8' | 'b1'
  hnswMaxConnectionsPerLayer?: number
  hnswCandidateListSizeForConstruction?: number
  granularity?: number
}

/** `rawType` is rendered verbatim after `TYPE`, e.g. `sparse_grams(3, 100, 512, 1, 3, 0)`. */
export interface RawSkipIndex extends SkipIndexBase {
  type: 'raw'
  rawType: string
}

/** `maxRows: 0` stores all unique values; `falsePositiveRate` defaults to 0.025. */
export type SkipIndexDefinition = TextSkipIndex | VectorSimilaritySkipIndex | RawSkipIndex | SkipIndexBase &
  (
    | { type: 'minmax' }
    | { type: 'set'; maxRows: number }
    | { type: 'bloom_filter'; falsePositiveRate?: number }
    | {
        type: 'tokenbf_v1'
        sizeBytes: number
        hashFunctions: number
        randomSeed: number
      }
    | {
        type: 'ngrambf_v1'
        ngramSize: number
        sizeBytes: number
        hashFunctions: number
        randomSeed: number
      }
  )

export interface SelectProjectionDefinition {
  name: string
  query: string
}

/** `basic` is the only `type` ClickHouse accepts so far. */
export interface IndexProjectionDefinition {
  name: string
  /** Expression list, e.g. `receiver, sender`. */
  index: string
  type: string
}

export type ProjectionDefinition = SelectProjectionDefinition | IndexProjectionDefinition

/** ClickHouse enforces `check` only for new rows. It never validates `assume`, which the optimizer takes as a fact. */
export type TableConstraintDefinition =
  | { name: string; check: string; assume?: never }
  | { name: string; assume: string; check?: never }

// biome-ignore lint/suspicious/noEmptyInterface: must be an interface for declaration merging by plugins
export interface TablePlugins {}

type CreateMode = 'ifNotExists' | 'strict'

export interface DatabaseDefinition {
  kind: 'database'
  database: string
  name: string
  engine?: string
}

export type DatabaseReference = string | DatabaseDefinition

export interface SchemaObjectInput {
  database: DatabaseReference
  renamedFrom?: { database?: DatabaseReference; name: string }
}

export interface TableDefinition {
  kind: 'table'
  database: string
  createMode?: CreateMode
  name: string
  renamedFrom?: { database?: string; name: string }
  as?: string
  /** DESCRIBE output before schema hooks. */
  inferredColumns?: ColumnDefinition[]
  columns: ColumnDefinition[]
  engine: string
  primaryKey: string[]
  orderBy: string[]
  uniqueKey?: string[]
  sampleBy?: string
  partitionBy?: string
  ttl?: string
  settings?: Record<string, string | number | boolean>
  indexes?: SkipIndexDefinition[]
  projections?: ProjectionDefinition[]
  constraints?: TableConstraintDefinition[]
  comment?: string
  plugins?: TablePlugins
  /** Only in the snapshot, set by `--cutover-old keep`: `generate` does not plan a drop of the table until `--drop-retained`. */
  retainedBy?: { cutover: string }
}

export interface ColumnInput extends Omit<ColumnDefinition, 'type' | 'ttl'> {
  type: ColumnDefinition['type'] | z.ZodType
  ttl?: string | SQLFragment
}

export interface TableColumns<C extends ColumnInput = ColumnInput> {
  /** The `t` type a column was declared with: `p('city', events.column('city'))`. */
  column<const N extends TypedColumnName<C>>(name: N): Extract<C, { name: N }>['type']
}

type TypedColumnName<C> = C extends { name: infer N extends string; type: z.ZodType } ? N : never

type TableFields = Omit<TableDefinition, keyof SchemaObjectInput | 'as' | 'inferredColumns'> &
  SchemaObjectInput & { as?: string | SQLFragment }

export type InferredTableInput = (Omit<TableInput, 'columns'> | Omit<KeylessTableInput, 'columns'>) & {
  as: string | SQLFragment
  columns: 'infer'
}

/** An omitted `primaryKey` inherits ORDER BY. */
export type TableInput<C extends ColumnInput = ColumnInput> = Omit<TableFields, 'kind' | 'sampleBy' | 'primaryKey' | 'retainedBy' | 'columns'> & {
  columns: C[]
  sampleBy?: string | SQLFragment
  primaryKey?: string[]
}

export type KafkaTableInput<C extends ColumnInput = ColumnInput> = Omit<TableFields,
  'kind' | 'retainedBy' | 'columns' | 'engine' | 'primaryKey' | 'orderBy' | 'sampleBy' | 'partitionBy' | 'uniqueKey' | 'ttl' | 'indexes' | 'projections' | 'constraints'
> & {
  columns: C[]
  engine: 'Kafka' | `Kafka(${string})`
  primaryKey?: never
  orderBy?: never
  sampleBy?: never
  partitionBy?: never
  uniqueKey?: never
  ttl?: never
  indexes?: never
  projections?: never
  constraints?: never
}

/** Other engines without sort order go through `TableInput` with `orderBy: []`. */
export type KeylessTableEngine =
  | `Distributed(${string})`
  | `Merge(${string})`
  | `Buffer(${string})`
  | 'Memory' | `Memory(${string})`
  | 'Null' | `Null(${string})`
  | 'Log' | `Log(${string})`
  | 'TinyLog' | `TinyLog(${string})`
  | 'StripeLog' | `StripeLog(${string})`
  | 'Set' | `Set(${string})`
  | `Join(${string})`

export type KeylessTableInput<C extends ColumnInput = ColumnInput> = Omit<TableFields,
  'kind' | 'retainedBy' | 'columns' | 'engine' | 'primaryKey' | 'orderBy' | 'sampleBy' | 'partitionBy'
> & {
  columns: C[]
  engine: KeylessTableEngine
  primaryKey?: []
  orderBy?: []
  sampleBy?: never
  partitionBy?: never
}

export interface ViewSecurity {
  sqlSecurity?: 'DEFINER' | 'INVOKER' | 'NONE'
  definer?: string
}

export interface ViewDefinition extends ViewSecurity {
  kind: 'view'
  database: string
  createMode?: CreateMode | 'orReplace'
  name: string
  as: string
  comment?: string
}

export interface MaterializedViewRefresh {
  every?: string
  after?: string
  offset?: string
  randomize?: string
  dependsOn?: Array<{ database: string; name: string }>
  settings?: Record<string, string | number>
  append?: boolean
  empty?: boolean
}

export interface MaterializedViewDefinition extends ViewSecurity {
  kind: 'materialized_view'
  database: string
  createMode?: CreateMode
  name: string
  to: { database: string; name: string }
  refresh?: MaterializedViewRefresh
  as: string
  comment?: string
}

export interface DictionaryAttribute {
  name: string
  type: PrimitiveColumnType | string
  /** A literal: ClickHouse accepts no expression here. */
  default?: string | number | boolean
  /** Mutually exclusive with default. */
  expression?: string
  hierarchical?: boolean
  /** Only valid alongside hierarchical. */
  bidirectional?: boolean
  injective?: boolean
  isObjectId?: boolean
}

export interface DictionaryDefinition {
  kind: 'dictionary'
  database: string
  createMode?: CreateMode
  name: string
  renamedFrom?: { database?: string; name: string }
  attributes: DictionaryAttribute[]
  primaryKey: string[]
  /** Raw SOURCE(...) body, e.g. `MYSQL(host '...' password '${env}' ...)`. */
  source: string
  /** Raw LAYOUT(...) body, e.g. `HASHED()` / `COMPLEX_KEY_HASHED()`. */
  layout: string
  /** Raw LIFETIME(...) body, e.g. `300` / `MIN 300 MAX 360`. */
  lifetime: string
  /** Required by RANGE_HASHED / COMPLEX_KEY_RANGE_HASHED layouts. */
  range?: { min: string; max: string }
  settings?: Record<string, string | number>
  comment?: string
}

export type SchemaDefinition =
  | DatabaseDefinition
  | TableDefinition
  | ViewDefinition
  | MaterializedViewDefinition
  | DictionaryDefinition

export interface ChxCheckConfig {
  failOnPending?: boolean
  failOnChecksumMismatch?: boolean
  failOnDrift?: boolean
  /** Treats objects that are not in your schema as drift. Defaults to `false`; enable it only when chkit owns the entire database. */
  failOnExtraObjects?: boolean
  /** Try every view and materialized view in the schema against the live server. Defaults to `true`. */
  failOnBrokenViews?: boolean
}

export interface ChxSafetyConfig {
  allowDestructive?: boolean
}

export interface ChxUserClickHouseConfig {
  url: string
  username?: string
  password?: string
  database?: string
  secure?: boolean
  /** Adds `ON CLUSTER` to DDL: a name or a macro such as `{cluster}`. Leave unset for single-node, ClickHouse Cloud or ObsessionDB. */
  cluster?: string
  /** The server's own `index_granularity` default. Defaults to 8192; `drift`, `check`, `migrate` and `pull` stop when the server reports another value. */
  indexGranularity?: number
}

export interface ChxResolvedClickHouseConfig {
  url: string
  username: string
  password: string
  database: string
  secure: boolean
  cluster?: string
  /** Unset in a config built by hand; read it through `configuredIndexGranularity`. */
  indexGranularity?: number
}

export interface ChxInlinePluginRegistration<
  TPlugin = unknown,
  TOptions extends object = Record<string, unknown>,
> {
  plugin: TPlugin
  name?: string
  enabled?: boolean
  options?: TOptions
}

export type ChxPluginRegistration = ChxInlinePluginRegistration<unknown, object>

export interface ChxUserConfig {
  /** Glob patterns. Mutually exclusive with `entry`. */
  schema?: string | string[]
  /** Single module that exports the schema and plugin definitions. Mutually exclusive with `schema`. */
  entry?: string
  outDir?: string
  migrationsDir?: string
  metaDir?: string
  plugins?: ChxPluginRegistration[]
  logger?: Logger
  check?: ChxCheckConfig
  safety?: ChxSafetyConfig
  clickhouse?: ChxUserClickHouseConfig
}

export interface ChxResolvedConfig {
  schema: string[]
  entry?: string
  outDir: string
  migrationsDir: string
  metaDir: string
  plugins: ChxPluginRegistration[]
  logger?: Logger
  check: Required<ChxCheckConfig>
  safety: Required<ChxSafetyConfig>
  clickhouse?: ChxResolvedClickHouseConfig
}

export interface ChxConfigEnv {
  command?: string
  mode?: string
}

export type ChxConfigFn<T extends ChxUserConfig = ChxUserConfig> = (
  env: ChxConfigEnv
) => T | Promise<T>

export type ChxConfigInput<T extends ChxUserConfig = ChxUserConfig> = T | ChxConfigFn<T>
export type ChxConfig = ChxUserConfig
export type ResolvedChxConfig = ChxResolvedConfig

export interface SnapshotV1 {
  version: 1
  generatedAt: string
  definitions: SchemaDefinition[]
}

export type Snapshot = SnapshotV1

export type RiskLevel = 'safe' | 'caution' | 'danger'

export type MigrationOperationType =
  | 'create_database'
  | 'create_table'
  | 'drop_table'
  | 'create_view'
  | 'drop_view'
  | 'create_materialized_view'
  | 'drop_materialized_view'
  | 'alter_materialized_view_modify_refresh'
  | 'alter_materialized_view_modify_query'
  | 'alter_table_add_column'
  | 'alter_table_modify_column'
  | 'alter_table_drop_column'
  | 'alter_table_rename_column'
  | 'alter_table_rename_table'
  | 'alter_table_add_index'
  | 'alter_table_add_projection'
  | 'alter_table_modify_setting'
  | 'alter_table_drop_index'
  | 'alter_table_drop_projection'
  | 'alter_table_reset_setting'
  | 'alter_table_modify_sample_by'
  | 'alter_table_modify_ttl'
  | 'alter_table_modify_comment'
  | 'alter_table_add_constraint'
  | 'alter_table_drop_constraint'
  | 'create_dictionary'
  | 'drop_dictionary'
  | 'rename_dictionary'
  | 'exchange_tables'
  | 'cutover_validate'
  | 'cutover_wait_for_inserts'
  | 'cutover_snapshot'
  | 'cutover_sync_replicas'
  | 'cutover_copy'
  | 'cutover_verify'
  | 'cutover_reconcile'
  | 'cutover_attach'

/** `async` submits the statement and polls its query id; `barrier` waits until the INSERTs running at its start have finished. Unset means synchronous. */
export type MigrationOperationMode = 'async' | 'barrier'

export interface MigrationOperation {
  type: MigrationOperationType
  key: string
  risk: RiskLevel
  sql: string
  warning?: string
  mode?: MigrationOperationMode
  /** One line of SQL that `migrate` runs before it retries the statement; a guard that throws stops the retry. */
  beforeRetry?: string
}

export interface ColumnRenameSuggestion {
  kind: 'column'
  database: string
  table: string
  from: string
  to: string
  confidence: 'high'
  reason: string
  dropOperationKey: string
  addOperationKey: string
  confirmationSQL: string
}

export interface MigrationPlan {
  operations: MigrationOperation[]
  riskSummary: Record<RiskLevel, number>
  renameSuggestions: ColumnRenameSuggestion[]
}

export type ValidationIssueCode =
  | 'invalid_database_engine'
  | 'invalid_table_select'
  | 'ambiguous_ttl_whitespace'
  | 'ambiguous_partition_whitespace'
  | 'invalid_partition_unicode'
  | 'ambiguous_constraint_whitespace'
  | 'ambiguous_dictionary_source_whitespace'
  | 'ambiguous_dictionary_layout_whitespace'
  | 'invalid_view_security'
  | 'kafka_unsupported_clause'
  | 'engine_unsupported_clause'
  | 'kafka_column_default'
  | 'kafka_missing_setting'
  | 'invalid_setting_key'
  | 'kafka_invalid_setting'
  | 'kafka_change_requires_replacement'
  | 'column_kind_change_unsupported'
  | 'column_rename_part_read'
  | 'duplicate_object_name'
  | 'duplicate_column_name'
  | 'duplicate_index_name'
  | 'text_index_invalid_parameters'
  | 'vector_index_invalid_parameters'
  | 'raw_index_invalid_type'
  | 'duplicate_constraint_name'
  | 'constraint_invalid'
  | 'duplicate_projection_name'
  | 'projection_ambiguous_kind'
  | 'projection_empty_index'
  | 'invalid_sampling_key'
  | 'invalid_column_ttl'
  | 'primary_key_missing_column'
  | 'order_by_missing_column'
  | 'refresh_requires_every_or_after'
  | 'refresh_every_after_mutually_exclusive'
  | 'refresh_interval_format'
  | 'refresh_append_required_for_replicated_target'
  | 'refresh_depends_on_requires_every'
  | 'codec_chain_must_end_with_general'
  | 'codec_chain_multiple_general'
  | 'codec_chain_empty'
  | 'codec_unknown'
  | 'codec_parameter_invalid'
  | 'codec_none_combined'
  | 'codec_chain_encryption_not_last'
  | 'codec_chain_no_compression'
  | 'codec_chain_float_order'
  | 'codec_type_unsupported'
  | 'column_default_kind_invalid'
  | 'column_expression_required'
  | 'column_expression_requires_fn'
  | 'column_kind_not_stored'
  | 'column_ephemeral_in_projection'
  | 'column_kind_codec_unsupported'
  | 'column_default_looks_like_expression'
  | 'column_default_invalid'
  | 'quoted_string_default'
  | 'dictionary_missing_primary_key'
  | 'dictionary_primary_key_missing_attribute'
  | 'dictionary_missing_source'
  | 'dictionary_missing_layout'
  | 'dictionary_missing_lifetime'
  | 'dictionary_attribute_default_expression_exclusive'
  | 'dictionary_range_missing_attribute'
  | 'dictionary_bidirectional_requires_hierarchical'
  | 'invalid_create_mode'
  | 'invalid_identifier'
  | 'cutover_unsupported'

export interface ValidationIssue {
  code: ValidationIssueCode
  kind: SchemaDefinition['kind']
  database: string
  name: string
  message: string
}
