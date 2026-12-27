import { describe, expect, test } from 'bun:test'

import { waitForDDLPropagation } from './ddl-propagation.js'
import { createLiveExecutor, createPrefix, getLiveEnv, quoteIdent, waitForTable, waitForView } from './e2e-testkit.js'
import type { ClickHouseExecutor, ClickHouseSettings } from './index.js'
import { allReplicas, resolveReplicaFanout, stringLiteral } from './replicas.js'

/**
 * `migrate` calls waitForDDLPropagation after every statement. On managed
 * ClickHouse (e.g. ObsessionDB) DDL propagates asynchronously, so creating a
 * view that reads another view only succeeds reliably once the first CREATE
 * is visible (#231). The executor is live; the wrapper only records the
 * polling queries.
 */
describe('@chkit/clickhouse waitForDDLPropagation e2e', () => {
  test('waits for created views and materialized views to appear and dropped ones to disappear', async () => {
    const liveEnv = getLiveEnv()
    const executor = createLiveExecutor(liveEnv)
    const db = liveEnv.clickhouseDatabase
    const p = createPrefix('ddlwait')
    const source = `${p}src`
    const target = `${p}dst`
    const view = `${p}v`
    const materializedView = `${p}mv`
    const object = (name: string) => `${quoteIdent(db)}.${quoteIdent(name)}`
    const { pollingQueries, listed, listedAsView, queriesListed } = await recordPollingQueries(executor)

    try {
      await executor.command(`CREATE TABLE ${object(source)} (id UInt64) ENGINE = MergeTree ORDER BY id`)
      await executor.command(`CREATE TABLE ${object(target)} (id UInt64) ENGINE = MergeTree ORDER BY id`)
      await waitForTable(executor, db, source)
      await waitForTable(executor, db, target)

      await executor.command(`CREATE VIEW ${object(view)} AS SELECT id FROM ${object(source)}`)
      expect(await pollingQueries('create_view', `view:${db}.${view}`)).toEqual([listedAsView(db, view)])

      await executor.command(
        `CREATE MATERIALIZED VIEW ${object(materializedView)} TO ${object(target)} AS SELECT id FROM ${object(source)}`
      )
      expect(await pollingQueries('create_materialized_view', `materialized_view:${db}.${materializedView}`)).toEqual([
        listedAsView(db, materializedView),
      ])
      // MODIFY REFRESH keys carry a suffix; the wait checks the view still exists.
      expect(
        await pollingQueries('alter_materialized_view_modify_refresh', `materialized_view:${db}.${materializedView}:refresh`)
      ).toEqual([listed(db, materializedView)])
      // After MODIFY QUERY every replica must list the view with one query.
      await executor.command(`ALTER TABLE ${object(materializedView)} MODIFY QUERY SELECT id FROM ${object(source)} WHERE id > 1`)
      expect(
        await pollingQueries('alter_materialized_view_modify_query', `materialized_view:${db}.${materializedView}:query`)
      ).toEqual([queriesListed(db, materializedView)])

      await executor.command(`DROP VIEW ${object(view)}`)
      expect(await pollingQueries('drop_view', `view:${db}.${view}`)).toEqual([listed(db, view)])
      await executor.command(`DROP VIEW ${object(materializedView)}`)
      expect(await pollingQueries('drop_materialized_view', `materialized_view:${db}.${materializedView}`)).toEqual([
        listed(db, materializedView),
      ])
    } finally {
      await executor.command(`DROP VIEW IF EXISTS ${object(view)}`)
      await executor.command(`DROP VIEW IF EXISTS ${object(materializedView)}`)
      await executor.command(`DROP TABLE IF EXISTS ${object(source)}`)
      await executor.command(`DROP TABLE IF EXISTS ${object(target)}`)
      await executor.close()
    }
  }, 120_000)

  test('waits for objects and columns whose names contain quotes and backslashes', async () => {
    const liveEnv = getLiveEnv()
    const executor = createLiveExecutor(liveEnv)
    const db = liveEnv.clickhouseDatabase
    const p = createPrefix('ddlwait_quoted')
    const table = `${p}o'brien\\t`
    const view = `${p}o'brien\\v`
    const column = `it's\\c`
    const object = (name: string) => `${quoteIdent(db)}.${quoteIdent(name)}`
    const wait = (operationType: string, operationKey: string) =>
      expect(waitForDDLPropagation(executor, operationType, operationKey)).resolves.toBeUndefined()

    try {
      await executor.command(`CREATE TABLE ${object(table)} (id UInt64) ENGINE = MergeTree ORDER BY id`)
      await wait('create_table', `table:${db}.${table}`)
      await executor.command(`ALTER TABLE ${object(table)} ADD COLUMN ${quoteIdent(column)} String`)
      await wait('alter_table_add_column', `table:${db}.${table}:column:${column}`)
      await executor.command(`CREATE VIEW ${object(view)} AS SELECT id FROM ${object(table)}`)
      await wait('create_view', `view:${db}.${view}`)
      await executor.command(`DROP VIEW ${object(view)}`)
      await wait('drop_view', `view:${db}.${view}`)
    } finally {
      await executor.command(`DROP VIEW IF EXISTS ${object(view)}`)
      await executor.command(`DROP TABLE IF EXISTS ${object(table)}`)
      await executor.close()
    }
  }, 120_000)

  test('waits for the whole name of objects and columns whose names contain colons', async () => {
    const liveEnv = getLiveEnv()
    const executor = createLiveExecutor(liveEnv)
    const db = liveEnv.clickhouseDatabase
    const p = createPrefix('ddlwait_colon')
    const table = `${p}t:1`
    const target = `${p}dst`
    const column = 'c:1'
    const view = `${p}v:1`
    // Ends like a MODIFY REFRESH key, so only the key's last `:refresh` is cut.
    const materializedView = `${p}mv:refresh`
    const queryView = `${p}mv:query`
    const object = (name: string) => `${quoteIdent(db)}.${quoteIdent(name)}`
    const { pollingQueries, listed, listedAsView, columnListed, indexListed, queriesListed } = await recordPollingQueries(executor)

    try {
      await executor.command(`CREATE TABLE ${object(table)} (id UInt64) ENGINE = MergeTree ORDER BY id`)
      expect(await pollingQueries('create_table', `table:${db}.${table}`)).toEqual([listed(db, table)])
      await executor.command(`ALTER TABLE ${object(table)} ADD COLUMN ${quoteIdent(column)} String`)
      expect(await pollingQueries('alter_table_add_column', `table:${db}.${table}:column:${column}`)).toEqual([
        columnListed(db, table, column),
      ])
      await executor.command(`ALTER TABLE ${object(table)} ADD INDEX ${quoteIdent('i:1')} id TYPE minmax GRANULARITY 1`)
      expect(await pollingQueries('alter_table_add_index', `table:${db}.${table}:index:i:1`)).toEqual([
        indexListed(db, table, 'i:1'),
      ])
      // Other ALTER keys carry a suffix too; the wait checks the table still exists.
      expect(await pollingQueries('alter_table_add_projection', `table:${db}.${table}:projection:p:1`)).toEqual([
        listed(db, table),
      ])

      await executor.command(`CREATE TABLE ${object(target)} (id UInt64) ENGINE = MergeTree ORDER BY id`)
      await waitForTable(executor, db, target)
      await executor.command(`CREATE VIEW ${object(view)} AS SELECT id FROM ${object(table)}`)
      expect(await pollingQueries('create_view', `view:${db}.${view}`)).toEqual([listedAsView(db, view)])
      await executor.command(
        `CREATE MATERIALIZED VIEW ${object(materializedView)} TO ${object(target)} AS SELECT id FROM ${object(table)}`
      )
      expect(await pollingQueries('create_materialized_view', `materialized_view:${db}.${materializedView}`)).toEqual([
        listedAsView(db, materializedView),
      ])
      expect(
        await pollingQueries('alter_materialized_view_modify_refresh', `materialized_view:${db}.${materializedView}:refresh`)
      ).toEqual([listed(db, materializedView)])
      await executor.command(
        `CREATE MATERIALIZED VIEW ${object(queryView)} TO ${object(target)} AS SELECT id FROM ${object(table)}`
      )
      await waitForView(executor, db, queryView)
      await executor.command(`ALTER TABLE ${object(queryView)} MODIFY QUERY SELECT id FROM ${object(table)} WHERE id > 1`)
      expect(
        await pollingQueries('alter_materialized_view_modify_query', `materialized_view:${db}.${queryView}:query`)
      ).toEqual([queriesListed(db, queryView)])

      // A drop wait that polled a shortened name would pass without waiting.
      await executor.command(`DROP VIEW ${object(view)}`)
      expect(await pollingQueries('drop_view', `view:${db}.${view}`)).toEqual([listed(db, view)])
      await executor.command(`DROP VIEW ${object(materializedView)}`)
      expect(await pollingQueries('drop_materialized_view', `materialized_view:${db}.${materializedView}`)).toEqual([
        listed(db, materializedView),
      ])
      await executor.command(`DROP TABLE ${object(table)}`)
      expect(await pollingQueries('drop_table', `table:${db}.${table}`)).toEqual([listed(db, table)])
    } finally {
      await executor.command(`DROP VIEW IF EXISTS ${object(view)}`)
      await executor.command(`DROP VIEW IF EXISTS ${object(materializedView)}`)
      await executor.command(`DROP VIEW IF EXISTS ${object(queryView)}`)
      await executor.command(`DROP TABLE IF EXISTS ${object(table)}`)
      await executor.command(`DROP TABLE IF EXISTS ${object(target)}`)
      await executor.close()
    }
  }, 120_000)

  test('a password-only dictionary replace changes the catalog uuid and not the redacted definition', async () => {
    const liveEnv = getLiveEnv()
    const executor = createLiveExecutor(liveEnv)
    const db = liveEnv.clickhouseDatabase
    const dict = `${createPrefix('ddlwait_pwd')}dict`
    const object = `${quoteIdent(db)}.${quoteIdent(dict)}`
    const definition = (password: string) =>
      `CREATE OR REPLACE DICTIONARY ${object} (id UInt64, name String) PRIMARY KEY id ` +
      `SOURCE(HTTP(URL 'http://127.0.0.1:1/rows' FORMAT 'JSONEachRow' CREDENTIALS(USER 'default' PASSWORD '${password}'))) ` +
      `LAYOUT(FLAT()) LIFETIME(MIN 0 MAX 300)`
    const catalog = async () => {
      const rows = await executor.query<{ uuid: string; create_table_query: string }>(
        `SELECT toString(uuid) AS uuid, create_table_query FROM system.tables WHERE database = ${stringLiteral(db)} AND name = ${stringLiteral(dict)} AND engine = 'Dictionary'`,
      )
      expect(rows).toHaveLength(1)
      return rows[0]
    }

    try {
      await executor.command(definition('secret-one'))
      await waitForDDLPropagation(executor, 'create_dictionary', `dictionary:${db}.${dict}`)
      const before = await catalog()
      await executor.command(definition('secret-two'))
      await waitForDDLPropagation(executor, 'create_dictionary', `dictionary:${db}.${dict}`)
      const after = await catalog()

      expect(before?.uuid).not.toBe('00000000-0000-0000-0000-000000000000')
      expect(after?.uuid).not.toBe(before?.uuid)
      expect(after?.create_table_query).toBe(before?.create_table_query)
      expect(after?.create_table_query).toContain("PASSWORD '[HIDDEN]'")
    } finally {
      await executor.command(`DROP DICTIONARY IF EXISTS ${object}`)
      await executor.close()
    }
  }, 120_000)
})

/**
 * Wraps the live executor so each call runs waitForDDLPropagation and returns
 * the distinct polling queries it sent, along with the queries it should send
 * on this target: one replica reads the system table directly, several replicas
 * count the replicas that show the change (#265).
 */
async function recordPollingQueries(executor: ClickHouseExecutor) {
  const queries: string[] = []
  // The definition waits poll through openConcurrent(), so record those too.
  const record = (target: ClickHouseExecutor): ClickHouseExecutor => {
    const open = target.openConcurrent?.bind(target)
    return {
      ...target,
      async query<T>(sql: string, settings?: ClickHouseSettings): Promise<T[]> {
        queries.push(sql)
        return target.query<T>(sql, settings)
      },
      ...(open ? { openConcurrent: () => record(open()) } : {}),
    }
  }
  const recording = record(executor)
  const fanout = await resolveReplicaFanout(recording)
  const polled = (source: string, where: string) =>
    fanout
      ? `SELECT count(DISTINCT hostName()) AS replicas FROM ${allReplicas(fanout, source)} WHERE ${where}`
      : `SELECT 1 AS x FROM ${source} WHERE ${where}`
  // The polling queries for names that need no escaping in a string literal.
  const listed = (db: string, name: string) => polled('system.tables', `database = '${db}' AND name = '${name}'`)
  return {
    async pollingQueries(operationType: string, operationKey: string): Promise<string[]> {
      queries.length = 0
      await waitForDDLPropagation(recording, operationType, operationKey)
      return [...new Set(queries)].filter((sql) => !sql.startsWith('SELECT hostName() AS replica, engine'))
    },
    listed,
    listedAsView: (db: string, name: string) =>
      polled('system.tables', `database = '${db}' AND name = '${name}' AND engine LIKE '%View%'`),
    queriesListed: (db: string, name: string) =>
      `SELECT count(DISTINCT hostName()) AS replicas, uniqExact(as_select) AS queries FROM ${fanout ? allReplicas(fanout, 'system.tables') : 'system.tables'} WHERE database = '${db}' AND name = '${name}'`,
    // A column wait reads every replica's definition, not a count.
    columnListed: (db: string, table: string, column: string) =>
      `SELECT hostName() AS replica, type, default_kind, default_expression, comment, compression_codec FROM ${fanout ? allReplicas(fanout, 'system.columns') : 'system.columns'} WHERE database = '${db}' AND table = '${table}' AND name = '${column}'`,
    indexListed: (db: string, table: string, index: string) =>
      polled('system.data_skipping_indices', `database = '${db}' AND table = '${table}' AND name = '${index}'`),
  }
}
