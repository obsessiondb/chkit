export { sql, type SQLFragment } from './sql-tag.js'
export * from './flags.js'
export * from './model.js'
export { withLogFields, type LogFields, type Logger } from './logger.js'
export { isKafkaEngine, parseKafkaSettings, kafkaSettingFingerprint } from './kafka.js'
export { engineName, isDistributedEngine, isMergeTreeEngine, replicatedEngineAsShared, supportsSortOrder } from './engine.js'
export {
  findMatchingParen,
  findQuoteEnd,
  findTopLevelSQLPattern,
  isQuoteChar,
  stripWrappingParens,
} from './sql-scan.js'
export { stringLiteralBytes } from './text-index-sql.js'
export { identifierName, isTrivia, stringLiteralValue, tokenizeSQL, type SQLToken } from './sql-lexer.js'
export { hasConflictMarkers } from './conflict-markers.js'
export { compareCodePoints } from './order.js'
export {
  canonicalizeDefinition,
  canonicalizeDefinitions,
  collectDefinitionsFromModule,
  definitionKey,
  type CanonicalizeOptions,
} from './canonical.js'
export { effectiveViewSecurity } from './view-security.js'
export { assertViewOutputsInTarget, listWritableColumns, parseMaterializedViewTarget } from './view-outputs.js'
export { assertViewReplacementSafe, viewReplacementScope, VIEW_REPLACEMENT_WARNING } from './view-replacement.js'
export { alterRank, assertInitialLoadsSafe, operationKeyComparator, planDiff, planRenamedColumnChanges } from './planner.js'
export { isColumnStatement, orderColumnStatements } from './column-order.js'
export { renameChangedColumns } from './column-rename.js'
export { groupTypeChanges } from './column-type-group.js'
export type { ColumnStatementDefinitions } from './column-cycle-repair.js'
export { columnRenameKey, type ColumnRename } from './column-reads.js'
export {
  AUTO_MINMAX_INDEX_PREFIX,
  DEFAULT_INDEX_GRANULARITY,
  READONLY_MERGE_TREE_SETTINGS,
  settingValueFingerprint,
  withDefaultIndexGranularity,
} from './table-settings.js'
export { relatedDefinitions } from './object-dependencies.js'
export { createSnapshot } from './snapshot.js'
export {
  TEXT_INDEX_GRANULARITY,
  canonicalizeTextIndex,
  normalizeTextIndexSQL,
  parseTextIndexParams,
  renderTextIndexType,
  textIndexFingerprint,
} from './text-index.js'
export {
  VECTOR_INDEX_GRANULARITY,
  canonicalizeVectorIndex,
  parseVectorIndexArgs,
  renderVectorIndexType,
  vectorIndexGranularity,
} from './vector-index.js'
export {
  canonicalizeConstraint,
  constraintExpression,
  constraintKind,
  renderConstraint,
  type ConstraintKind,
} from './constraint.js'
export { keyClauseFingerprint, samePartitionBy, splitTopLevelComma } from './key-clause.js'
export { insertColumnList, insertableColumnNames } from './insert-columns.js'
export { BATCH_ID_COLUMN, RUN_ID_COLUMN, INGESTED_AT_COLUMN, ingestionColumns, rawTable } from './ingestion.js'
export {
  quoteIdentifier,
  renderIdentifier,
  renderQualifiedName,
  unquoteIdentifiers,
} from './identifier.js'
export { literalDefaultFingerprint, parseColumnDefault, renderDefault, type ParsedColumnDefault } from './column-default.js'
export { isIndexProjection, normalizeProjectionIndex } from './projection.js'
export {
  isSyntheticEphemeralDefault,
  normalizeEngine,
  normalizeSQLFragment,
  normalizeStoredSQL,
  sqlExpressionFingerprint,
} from './sql-normalizer.js'
export { columnCodecFingerprint, columnTypeFingerprint, renderColumnType, renderDictionarySQL, renderKeyClauseColumns, renderRefreshClause, toCreateSQL, withPlainQuotes } from './sql.js'
export { hasShorthandCast, samplingFingerprint } from './sampling-key.js'
export { STRICT_READ_SETTINGS } from './read-settings.js'
export { applyOnClusterToPlan, onClusterClause } from './on-cluster.js'
export {
  CUTOVER_COPY_MODES,
  CUTOVER_OLD_TABLE_MODES,
  cutoverNames,
  formatCutoverMetadata,
  nestedFields,
  parseCutoverMetadata,
  parseCutoverRequest,
  planCutover,
  readsTable,
  type CutoverCopyMode,
  type CutoverMetadata,
  type CutoverNames,
  type CutoverOldTableMode,
  type CutoverOptions,
  type CutoverRequest,
  type PlannedCutover,
} from './cutover.js'
export {
  canonicalizeCodec,
  codec,
  codecFingerprint,
  codecsEqual,
  isGeneralCodec,
  isPreprocessorCodec,
  isRawCodec,
  parseCodec,
  renderCodec,
} from './codec.js'
export { assertSnapshotSettingKeys, assertValidDefinitions, collectDefinitionWarnings, validateDefinitions, validateQuotedWhitespaceChanges } from './validate.js'
export { createPluginRunner, wrapPluginRun, type PluginRunContext } from './plugin-error.js'
export {
  splitSqlStatements,
  extractExecutableStatements,
  extractExecutableStatementsWithComments,
  extractLegacyExecutableStatements,
  type ExecutableStatementWithComments,
} from './sql-splitter.js'
export { assertInitialLoadTargetAbsent, isInitialLoadStatement } from './initial-load.js'
export { statementFingerprint } from './sql-fingerprint.js'
export { parseJsonEachRow, parseJsonEachRowLine, roundTripNumber } from './exact-json.js'
export { t } from './clickhouse-type.js'
export { p, type NamedParam } from './query-param.js'
export {
  createQuery,
  query,
  type CreateQueryOptions,
  type Query,
  type QueryCallOptions,
  type QueryClient,
  type QueryDefinition,
  type QueryInterpolation,
  type QueryObjectRef,
  type QueryOptions,
  type QueryResult,
  type QueryTag,
} from './query.js'
