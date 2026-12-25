import type { ClickHouseExecutor, ClickHouseSettings, QueryControlOptions, QueryStatusOptions, SubmitOptions } from '@chkit/clickhouse'

import { debug, isDebugEnabled } from '../debug.js'

function truncate(sql: string): string {
  return sql.length > 200 ? `${sql.slice(0, 200)}...` : sql
}

async function trace<T>(
  label: string,
  describeOk: ((result: T) => string) | null,
  fn: () => Promise<T>,
): Promise<T> {
  const start = performance.now()
  try {
    const result = await fn()
    const detail = describeOk ? ` — ${describeOk(result)}` : ''
    debug('clickhouse', `${label} OK${detail} (${Math.round(performance.now() - start)}ms)`)
    return result
  } catch (error) {
    debug(
      'clickhouse',
      `${label} FAILED (${Math.round(performance.now() - start)}ms)`,
      error instanceof Error ? error.message : error,
    )
    throw error
  }
}

export function wrapExecutorWithDebug(
  executor: ClickHouseExecutor,
): ClickHouseExecutor {
  if (!isDebugEnabled()) return executor
  const explainSyntax = executor.explainSyntax?.bind(executor)
  const queryJson = executor.queryJson?.bind(executor)

  const systemTableSource = executor.systemTableSource?.bind(executor)
  const openConcurrent = executor.openConcurrent?.bind(executor)
  const commandGuarded = executor.commandGuarded?.bind(executor)
  const commandTracked = executor.commandTracked?.bind(executor)
  const queryControl = executor.queryControl?.bind(executor)

  return {
    // Backfill proves a failed chunk only through an executor that sends once (#765).
    ...(executor.submitSendsOnce ? { submitSendsOnce: true } : {}),
    ...(executor.queryControlCluster ? { queryControlCluster: executor.queryControlCluster } : {}),
    ...(systemTableSource ? { systemTableSource } : {}),
    ...(openConcurrent ? { openConcurrent: () => wrapExecutorWithDebug(openConcurrent()) } : {}),
    ...(commandTracked ? {
      commandTracked(sql: string, check: () => void, beforeAttempt: () => Promise<string>, settings?: ClickHouseSettings) {
        return trace('tracked command', null, () => commandTracked(sql, check, beforeAttempt, settings))
      },
    } : {}),
    ...(queryControl ? {
      queryControl<T>(sql: string, timeoutMs: number, options?: QueryControlOptions) {
        return trace('query control', (rows) => `${rows.length} rows`, () => queryControl<T>(sql, timeoutMs, options))
      },
    } : {}),
    ...(commandGuarded ? {
      commandGuarded(sql: string, check: () => void, settings?: ClickHouseSettings): Promise<void> {
        debug('clickhouse', `command: ${truncate(sql)}`)
        return trace('command', null, () => commandGuarded(sql, check, settings))
      },
    } : {}),
    command(sql: string, settings?: ClickHouseSettings): Promise<void> {
      debug('clickhouse', `command: ${truncate(sql)}`)
      return trace('command', null, () => executor.command(sql, settings))
    },
    query<T>(sql: string, settings?: ClickHouseSettings): Promise<T[]> {
      debug('clickhouse', `query: ${truncate(sql)}`)
      return trace('query', (rows) => `${rows.length} rows`, () => executor.query<T>(sql, settings))
    },
    ...(explainSyntax ? {
      explainSyntax: (query: string) => trace('EXPLAIN SYNTAX', null, () => explainSyntax(query)),
    } : {}),
    ...(queryJson
      ? {
          queryJson<T extends Record<string, unknown>>(sql: string, settings?: ClickHouseSettings) {
            debug('clickhouse', `queryJson: ${truncate(sql)}`)
            return trace(
              'queryJson',
              (payload) => `${payload.rows} rows`,
              () => queryJson<T>(sql, settings),
            )
          },
        }
      : {}),
    insert<T extends Record<string, unknown>>(params: {
      table: string
      values: T[]
      compressed?: boolean
    }): Promise<void> {
      debug(
        'clickhouse',
        `insert into ${params.table} — ${params.values.length} rows`,
      )
      return trace('insert', null, () => executor.insert(params))
    },
    submit(sql: string, queryId?: string, settings?: ClickHouseSettings, options?: SubmitOptions): Promise<string> {
      debug(
        'clickhouse',
        `submit${queryId ? ` (id: ${queryId})` : ''}: ${truncate(sql)}`,
      )
      return trace('submit', (id) => `id: ${id}`, () => executor.submit(sql, queryId, settings, options))
    },
    queryStatus(queryId: string, options?: QueryStatusOptions) {
      debug('clickhouse', `queryStatus for ${queryId}`)
      return trace(
        'queryStatus',
        (status) => status.status,
        () => executor.queryStatus(queryId, options),
      )
    },
    listSchemaObjects(databases?: string[]) {
      debug('clickhouse', 'listSchemaObjects')
      return trace(
        'listSchemaObjects',
        (objects) => `${objects.length} objects`,
        () => executor.listSchemaObjects(databases),
      )
    },
    listTableDetails(databases, ...rest) {
      debug('clickhouse', `listTableDetails for databases: [${databases.join(', ')}]`)
      return trace(
        'listTableDetails',
        (tables) => `${tables.length} tables`,
        () => executor.listTableDetails(databases, ...rest),
      )
    },
    async close(): Promise<void> {
      debug('clickhouse', 'closing connections')
      await executor.close()
    },
  }
}
