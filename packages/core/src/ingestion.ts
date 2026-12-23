import { table, type DatabaseReference, type ColumnDefinition, type TableDefinition } from './model.js'

export const BATCH_ID_COLUMN = '_chkit_batch_id'
export const RUN_ID_COLUMN = '_chkit_run_id'
export const INGESTED_AT_COLUMN = '_chkit_ingested_at'

/**
 * Runtime-owned metadata every ingestion destination table carries. Spread it
 * into the table's `columns`. `_chkit_ingested_at` is destination-owned: it is
 * never sent by the loader, so it records the physical publication time even
 * when a retry recomputes it under the same deduplication token.
 */
export const ingestionColumns: readonly ColumnDefinition[] = [
  { name: BATCH_ID_COLUMN, type: 'String' },
  { name: RUN_ID_COLUMN, type: 'String' },
  { name: INGESTED_AT_COLUMN, type: "DateTime64(6, 'UTC')", default: 'fn:now64(6)' },
]

/**
 * Landing table for provider objects: a stable id plus their JSON-compatible
 * fields in a native JSON column, subject to ClickHouse JSON semantics. Typed
 * shapes are derived inside ClickHouse (views or materialized views), so changing a transform
 * never requires re-fetching the source. Replays and overlapping windows
 * collapse to the latest ingested version of each id.
 */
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
