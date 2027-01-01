import type { ClickHouseExecutor } from '@chkit/clickhouse'
import { BATCH_ID_COLUMN, RUN_ID_COLUMN, INGESTED_AT_COLUMN, insertColumnList, insertableColumnNames, type TableDefinition } from '@chkit/core'

import type { DestinationAdapter, Row } from './types.js'

export { BATCH_ID_COLUMN, RUN_ID_COLUMN, INGESTED_AT_COLUMN, ingestionColumns, rawTable } from '@chkit/core'
export const REST_COLUMN = '_chkit_rest'

// Not an interface: it must be assignable to the index-signature Row type.
export type RawRow = {
  id: string
  raw: unknown
}

export function rawRows<T>(items: readonly T[], id: (item: T) => string): RawRow[] {
  return items.map((item) => ({ id: id(item), raw: item }))
}

export function createClickHouseDestination(executor: ClickHouseExecutor): DestinationAdapter {
  return {
    async insert({ table, rows, token }) {
      if (rows.length === 0) return
      const columns = insertColumnList(table)
      await executor.insert({
        table: `${table.database}.${table.name}`,
        values: toJsonRows(rows),
        stream: true,
        ...(columns ? { columns } : {}),
        settings: {
          insert_deduplication_token: token,
          wait_for_async_insert: 1,
          date_time_input_format: 'best_effort',
          input_format_try_infer_datetimes: 0,
        },
      })
    },
  }
}

/** Returns the moved field names. Without a `_chkit_rest` column, unknown top-level keys fail the stream. */
export function moveUnknownFields(streamId: string, table: TableDefinition, rows: readonly Row[]): { rows: Row[]; fields: string[] } {
  const name = `${table.database}.${table.name}`
  const accepted = new Set([...insertableColumnNames(table), BATCH_ID_COLUMN, RUN_ID_COLUMN, INGESTED_AT_COLUMN])
  const nested = new Set(table.columns.filter((column) => /^Nested\s*\(/i.test(column.type.trim())).map((column) => column.name))
  const unknown = new Set<string>()
  const shaped = rows.map((row) => {
    const extras: [string, unknown][] = []
    for (const [key, value] of Object.entries(row)) {
      if (value === undefined || (accepted.has(key) && key !== REST_COLUMN)) continue
      if (key === REST_COLUMN) throw new Error(`Stream "${streamId}" sets ${REST_COLUMN} on a row for ${name}; ChKit fills it with the fields the table has no column for.`)
      if (nested.has(key)) throw new Error(`Destination ${name}: supply Nested column "${key}" as flattened "${key}.field" arrays, not a parent field.`)
      extras.push([key, value])
      unknown.add(key)
    }
    if (extras.length === 0) return row
    return { ...Object.fromEntries(Object.entries(row).filter(([key]) => accepted.has(key))), [REST_COLUMN]: Object.fromEntries(extras) }
  })
  const fields = [...unknown].sort()
  if (fields.length > 0 && !accepted.has(REST_COLUMN)) {
    throw new Error(`Stream "${streamId}" yielded fields ${name} has no column for: ${fields.join(', ')}. Map them to columns, or add a JSON column ${REST_COLUMN} to keep them.`)
  }
  return { rows: shaped, fields }
}

export function toJsonRows(rows: readonly Row[]): Row[] {
  return rows.map(toJsonRow)
}

export function toJsonRow(row: Row): Row {
  return JSON.parse(JSON.stringify(row, encodeJsonValue)) as Row
}

export class InvalidMapKey extends Error {
  constructor() {
    super('Map keys must be strings, numbers or bigint for JSONEachRow.')
  }
}

export function assertJsonMapKey(key: unknown): asserts key is string | number | bigint {
  if (typeof key !== 'string' && typeof key !== 'number' && typeof key !== 'bigint') {
    throw new InvalidMapKey()
  }
}

function encodeJsonValue(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number' && !Number.isFinite(value)) return Number.isNaN(value) ? 'nan' : value > 0 ? 'inf' : '-inf'
  if (value instanceof Map) {
    const entries = new Map<string, unknown>()
    for (const [key, entry] of value) {
      assertJsonMapKey(key)
      const encoded = String(key)
      if (entries.has(encoded)) throw new Error(`Map keys collide after JSON encoding: "${encoded}".`)
      entries.set(encoded, entry)
    }
    return Object.fromEntries(entries)
  }
  return value
}
