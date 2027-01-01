import { table, type DatabaseReference, type ColumnDefinition, type TableDefinition } from './model.js'

export const BATCH_ID_COLUMN = '_chkit_batch_id'
export const RUN_ID_COLUMN = '_chkit_run_id'
export const INGESTED_AT_COLUMN = '_chkit_ingested_at'

/** Spread into the table's `columns`. The loader never sends `_chkit_ingested_at`, so it records the physical publication time. */
export const ingestionColumns: readonly ColumnDefinition[] = [
  { name: BATCH_ID_COLUMN, type: 'String' },
  { name: RUN_ID_COLUMN, type: 'String' },
  { name: INGESTED_AT_COLUMN, type: "DateTime64(6, 'UTC')", default: 'fn:now64(6)' },
]

/** Replays and overlapping windows collapse to the latest ingested version of each id. */
export function rawTable(input: { database: DatabaseReference; name: string; comment?: string }): TableDefinition {
  return table({
    database: input.database,
    name: input.name,
    comment: input.comment,
    columns: [{ name: 'id', type: 'String' }, { name: 'raw', type: 'JSON' }, ...ingestionColumns],
    engine: `ReplacingMergeTree(${INGESTED_AT_COLUMN})`,
    primaryKey: ['id'],
    orderBy: ['id'],
  })
}
