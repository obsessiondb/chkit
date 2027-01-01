import type { ClickHouseExecutor } from './index.js'
import { allReplicas, resolveReplicaFanout, stringLiteral } from './replicas.js'

const ASYNC_INSERT_WINDOW_MINUTES = 10

export interface QualifiedTable {
  database: string
  name: string
}

export interface AsyncInsertGuardOptions {
  /** Without it the `default` cluster is probed (ObsessionDB). */
  cluster?: string
  log?: (line: string) => void
}

/**
 * ClickHouse binds a table's async insert buffer to its uuid: a rename or exchange before the flush drops the buffered rows,
 * and a writer with `wait_for_async_insert = 0` never learns of it.
 */
export async function assertNoFireAndForgetAsyncInserts(
  executor: ClickHouseExecutor,
  tables: QualifiedTable[],
  options: AsyncInsertGuardOptions = {},
): Promise<void> {
  const names = tables.map((table) => `${table.database}.${table.name}`)
  const fanout = await resolveReplicaFanout(executor, options.cluster)
  const source = fanout ? allReplicas(fanout, 'system.query_log') : 'system.query_log'
  let rows: Array<{ table: string; inserts: number | string }>
  try {
    rows = await executor.query(fireAndForgetInsertsSql(source, names))
  } catch (error) {
    options.log?.(
      `  warning: could not read system.query_log to check for fire-and-forget async inserts into ${names.join(', ')} (${error instanceof Error ? error.message.split('\n')[0] : String(error)}). Make sure no writer uses async_insert = 1 with wait_for_async_insert = 0 on these tables.`,
    )
    return
  }
  const found = rows.filter((row) => Number(row.inserts) > 0)
  if (found.length === 0) return
  const counts = found.map((row) => `${row.inserts} into ${row.table}`).join(', ')
  throw new Error(
    `Fire-and-forget async inserts (async_insert = 1, wait_for_async_insert = 0) ran in the last ${ASYNC_INSERT_WINDOW_MINUTES} minutes: ${counts}. ` +
      'ClickHouse drops the buffered rows of such an insert when its table is exchanged or renamed (TABLE_UUID_MISMATCH at flush), and the writer is never told. ' +
      'Switch these writers to wait_for_async_insert = 1 (an insert in flight at the swap then fails with a retryable error) or pause them, ' +
      `wait ${ASYNC_INSERT_WINDOW_MINUTES} minutes, and run chkit migrate --apply again.`,
  )
}

export function fireAndForgetInsertsSql(source: string, names: string[]): string {
  const effective = (setting: string) =>
    `if(mapContains(Settings, ${stringLiteral(setting)}), Settings[${stringLiteral(setting)}], (SELECT default FROM system.settings WHERE name = ${stringLiteral(setting)}))`
  const list = `[${names.map(stringLiteral).join(', ')}]`
  return [
    `SELECT arrayJoin(arrayIntersect(tables, ${list})) AS table, count() AS inserts FROM ${source}`,
    `WHERE event_date >= yesterday() AND event_time >= now() - INTERVAL ${ASYNC_INSERT_WINDOW_MINUTES} MINUTE`,
    "AND type = 'QueryFinish' AND query_kind = 'Insert' AND ProfileEvents['AsyncInsertQuery'] > 0",
    `AND hasAny(tables, ${list})`,
    `AND ${effective('wait_for_async_insert')} IN ('0', 'false')`,
    'GROUP BY table ORDER BY table',
  ].join(' ')
}
