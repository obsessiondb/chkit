import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'
import { materializedView, view } from '@chkit/core'

import { checkViews } from '../commands/check/views.js'
import { CORE_ENTRY, createLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic, runCli } from './e2e-testkit.js'

const db = createLiveExecutor(LOCAL_STACK_ENV)
const cleanups: (() => Promise<unknown>)[] = []
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  await db.close()
})

const EVENTS = "{ name: 'day', type: 'Date' }, { name: 'amount', type: 'UInt64' }, { name: 'price', type: 'UInt64' }"
const DAY_REMOVED = "{ name: 'amount', type: 'String' }, { name: 'price', type: 'UInt64', nullable: true }"

/** A project with its own databases, applied to the server. `check` is its check config, none by default. */
async function createProject(views = true) {
  const database = createPrefix('broken_views')
  const other = `${database}other`
  const dir = await mkdtemp(join(tmpdir(), 'chkit-broken-views-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  for (const name of [database, other]) {
    await db.command(`CREATE DATABASE ${name}`)
    cleanups.push(() => dropDatabase(db, name))
  }

  const run = async (args: string[], { exitCode = 0, check, user }: { exitCode?: number; check?: object; user?: { username: string; password: string } } = {}) => {
    const configPath = join(dir, 'clickhouse.config.ts')
    const credentials = user ?? { username: LOCAL_STACK_ENV.clickhouseUser, password: LOCAL_STACK_ENV.clickhousePassword }
    await writeFile(configPath, `export default ${JSON.stringify({
      schema: join(dir, 'schema.ts'), outDir: join(dir, 'chkit'), check, clickhouse: { url: LOCAL_STACK_ENV.clickhouseUrl, database, ...credentials },
    })}`)
    const result = runCli(dir, [...args, '--config', configPath], { CI: '1' })
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(exitCode)
    return result.stdout
  }
  const json = async (args: string[], options?: Parameters<typeof run>[1]) => JSON.parse(await run([...args, '--json'], options))

  const generate = async (events: string, extraView = '') => {
    await writeFile(join(dir, 'schema.ts'), `
import { dictionary, materializedView, schema, table, view } from ${JSON.stringify(CORE_ENTRY)}
const database = '${database}'
const v = (name, as) => view({ database, name, as })
const mv = (name, as, extra) => materializedView({ database, name, to: { database, name: 'target' }, as, ...extra })
const t = (name, columns, db = database) => table({ database: db, name, engine: 'MergeTree()', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }, ...columns] })
export default schema(
  t('events', [${events}]),
  t('source', []),
  t('target', [{ name: 'label', type: 'String' }]),
  t('states', [{ name: 'price', type: 'AggregateFunction(sum, UInt64)' }]),
  t('remote', [], '${other}'),
  ${views ? `v('ids', 'SELECT id FROM ${database}.events'),
  v('huge_scalar', 'SELECT id, (SELECT max(number) FROM numbers(1000000000000)) AS n FROM ${database}.events'),
  v('all_events', 'SELECT * FROM ${database}.events'),
  v('joined', 'SELECT s.id AS id, e.price AS price FROM ${database}.source AS s INNER JOIN ${database}.events AS e ON s.id = e.id'),
  v('join_key', 'SELECT s.id AS id FROM ${database}.source AS s INNER JOIN ${database}.events AS e ON s.id = e.amount'),
  v('days', 'SELECT id, day FROM ${database}.events'),
  v('days_chain', 'SELECT id FROM ${database}.days'),
  v('days_in', "SELECT id FROM ${database}.source WHERE id IN (SELECT id FROM ${database}.events WHERE day > '2020-01-01')"),
  v('totals', 'SELECT sum(amount) AS total FROM ${database}.events'),
  v('by_column', 'SELECT {column:Identifier} FROM ${database}.events'),
  v('other_database', 'SELECT id FROM ${other}.remote'),
  v('from_dictionary', "SELECT dictGet('${database}.labels_dict', 'label', id) AS label FROM ${database}.source"),
  mv('labels', "SELECT id, 'x' AS label FROM ${database}.source"),
  mv('labels_join', 'SELECT s.id AS id, toString(e.day) AS label FROM ${database}.source AS s INNER JOIN ${database}.events AS e ON s.id = e.id'),
  mv('price_state', 'SELECT s.id AS id, sumState(e.price) AS price FROM ${database}.source AS s LEFT JOIN ${database}.events AS e ON s.id = e.id GROUP BY id', { to: { database, name: 'states' } }),
  mv('labels_refresh', "SELECT id, 'x' AS label FROM ${database}.ids", { refresh: { every: '1 YEAR', append: true } }),
  mv('secret_key', "SELECT id, hex(encrypt('aes-256-ecb', toString(id), '01234567890123456789012345678901')) AS label FROM ${database}.source"),
  mv('secret_remote', "SELECT id, 'x' AS label FROM remote('127.0.0.2:9000', ${database}.source, '${LOCAL_STACK_ENV.clickhouseUser}', '${LOCAL_STACK_ENV.clickhousePassword}')", { refresh: { every: '1 YEAR', append: true } }),` : ''}
  ${extraView}
)`)
    await run(['generate'])
  }

  await db.command(`CREATE TABLE ${database}.labels_source (id UInt64, label String) ENGINE = MergeTree ORDER BY id`)
  await db.command(`CREATE DICTIONARY ${database}.labels_dict (id UInt64, label String) PRIMARY KEY id SOURCE(CLICKHOUSE(TABLE 'labels_source' DB '${database}' USER '${LOCAL_STACK_ENV.clickhouseUser}' PASSWORD '${LOCAL_STACK_ENV.clickhousePassword}')) LAYOUT(HASHED()) LIFETIME(0)`)
  await generate(EVENTS)
  await run(['migrate', '--apply'])

  return {
    database, other, dir, run, json, generate,
    parameterized: { view: `${database}.by_column`, reason: 'parameterized' },
    hidden: ['secret_key', 'secret_remote'].map((name) => ({ view: `${database}.${name}`, reason: 'hidden_secret' })),
    async migrate(events: string) {
      await generate(events)
      await run(['migrate', '--apply', '--allow-destructive'])
    },
    async createUser(name: string, settings: string, grants: string[]) {
      const user = { username: `${database}${name}`, password: crypto.randomUUID() }
      await db.command(`CREATE USER ${user.username} IDENTIFIED BY '${user.password}' ${settings && `SETTINGS ${settings}`}`)
      cleanups.push(() => db.command(`DROP USER IF EXISTS ${user.username}`))
      for (const grant of grants) await db.command(`GRANT ${grant} TO ${user.username}`)
      return user
    },
  }
}

test('without a check config, names exactly the views a migration broke, while drift stays clean', async () => {
  const { database, run, json, migrate, parameterized, hidden } = await createProject()
  await db.command(`INSERT INTO ${database}.events SELECT number, today(), 1, 1 FROM numbers(10)`)
  const rows = () => db.query(`SELECT count() AS n FROM ${database}.target`)
  const before = await rows()
  await migrate(DAY_REMOVED)

  const broken = ['all_events', 'days', 'days_chain', 'days_in', 'join_key', 'joined', 'labels_join', 'price_state', 'totals'].map((name) => ({
    view: `${database}.${name}`,
    error: expect.stringContaining(name === 'totals' ? 'String' : ['joined', 'price_state'].includes(name) ? 'Nullable' : name === 'join_key' ? 'common type' : 'day'),
  }))
  const views = { checked: 15, broken, notChecked: [parameterized, ...hidden] }
  const failed = { ok: false, failedChecks: ['broken_views'], drifted: false, pendingCount: 0, policy: { failOnBrokenViews: true }, views }
  expect(await json(['check'], { exitCode: 1 })).toMatchObject(failed)
  const text = await run(['check'], { exitCode: 1 })
  expect(text).toContain('Broken views: 9 (15 checked)\n')
  expect(text).toContain(`Views not checked: 3\n- ${database}.by_column: parameterized\n- ${database}.secret_key: hidden_secret\n`)

  const off = { failOnBrokenViews: false }
  const payload = await json(['check'], { check: off })
  expect(payload).toMatchObject({ ok: true, policy: { failOnBrokenViews: false } })
  expect(payload).not.toHaveProperty('views')
  expect(await json(['check', '--strict'], { check: off, exitCode: 1 })).toMatchObject(failed)
  expect(await json(['check', '--only-views'], { check: off, exitCode: 1 })).toEqual({
    command: 'check', schemaVersion: 1, ok: false, failedChecks: ['broken_views'], views,
  })
  expect(await rows()).toEqual(before)
}, 180_000)

test('a healthy project passes without a check config for every kind of user', async () => {
  const { database, other, run, json, migrate, createUser, parameterized, hidden } = await createProject()
  // What check needs without this policy.
  const basic = [`SELECT ON ${database}.*`, `SHOW COLUMNS ON ${other}.*`, 'SELECT ON system.data_skipping_indices', 'SELECT ON system.projections']
  const all = [...basic, `SELECT ON ${other}.*`, `dictGet ON ${database}.*`]
  const capped = await createUser('capped', 'max_execution_time = 30 MAX 30', all)
  const cached = await createUser('cached', "use_query_cache = 1, query_cache_nondeterministic_function_handling = 'ignore', query_cache_system_table_handling = 'ignore'", all)
  const nulls = await createUser('nulls', 'join_use_nulls = 1', all)
  // ClickHouse 26.12 has no old analyzer any more and ignores the setting.
  const old = await createUser('old', 'allow_experimental_analyzer = 0', all)
  const healthy = { ok: true, failedChecks: [], drifted: false, views: { checked: 15, broken: [], notChecked: [parameterized, ...hidden] } }
  for (const user of [undefined, capped, cached, nulls, old]) expect(await json(['check'], { user })).toMatchObject(healthy)

  const readonly = await createUser('readonly', 'readonly = 1', all)
  const { ok, views } = await json(['check'], { user: readonly })
  expect([ok, views.checked, views.broken, views.notChecked.length]).toEqual([true, 0, [], 18])
  expect(views.notChecked[0]).toEqual({ view: `${database}.all_events`, reason: 'settings_locked', error: expect.stringContaining('readonly = 2') })
  expect((await run(['check'], { user: readonly })).match(/settings_locked/g)).toHaveLength(1)
  expect((await json(['check', '--only-views'], { user: readonly, exitCode: 1 })).error.message).toContain('readonly = 2')

  const own = await json(['check', '--strict'], { user: await createUser('basic', '', basic) })
  expect(own).toMatchObject({ ok: true, views: { checked: 13, broken: [] } })
  expect(own.views.notChecked).toMatchObject([
    parameterized,
    { view: `${database}.from_dictionary`, reason: 'access_denied', error: expect.stringContaining('dictGet') },
    { view: `${database}.other_database`, reason: 'access_denied', error: expect.stringContaining('SELECT') },
    ...hidden,
  ])
  // SELECT on two tables: 26.12 also hides the query of a materialized view.
  const narrowUser = await createUser('narrow', '', [`SHOW TABLES ON ${database}.*`, `SELECT ON ${database}.source`, `SELECT ON ${database}.target`])
  const narrow = await json(['check', '--only-views'], { user: narrowUser, exitCode: 1 })
  expect(narrow).toMatchObject({ ok: false, failedChecks: ['views_not_checked'], views: { broken: [] } })
  expect(narrow.views.notChecked).toContainEqual({ view: `${database}.days`, reason: 'access_denied', error: expect.any(String) })

  const text = await run(['check', '--only-views'], { user: narrowUser, exitCode: 1 })
  expect(text).toMatch(/\.days: access_denied \(.*grant SELECT/)
  expect(text).toContain('--only-views fails on access_denied')

  await migrate(DAY_REMOVED)
  expect((await json(['check'], { user: capped, exitCode: 1 })).views.broken).toHaveLength(9)
  const found = (await json(['check'], { user: old, exitCode: 1 })).views.broken.map(({ view }: { view: string }) => view.split('.')[1])
  expect(found).toEqual(expect.arrayContaining(['all_events', 'days', 'days_in', 'join_key', 'labels_join', 'totals']))
  expect(['all_events', 'days', 'days_chain', 'days_in', 'join_key', 'joined', 'labels_join', 'price_state', 'totals']).toEqual(expect.arrayContaining(found))

  // With join_use_nulls = 1 the cast of price_state fails first and hides the join key error.
  await db.command(`DROP TABLE ${database}.events SYNC`)
  await db.command(`CREATE TABLE ${database}.events (id String, amount String, price UInt64) ENGINE = MergeTree ORDER BY id`)
  const noTarget = await createUser('no_target', '', [`SHOW TABLES ON ${database}.*`, ...['source', 'events', 'price_state'].map((name) => `SELECT, SHOW COLUMNS ON ${database}.${name}`)])
  for (const user of [nulls, noTarget]) {
    expect((await json(['check', '--only-views'], { user, exitCode: 1 })).views.broken)
      .toContainEqual({ view: `${database}.price_state`, error: expect.stringContaining('common type') })
  }
}, 180_000)

test('a materialized view that turns the old analyzer on for itself passes until a column it reads is dropped', async () => {
  const { database, other, run, json, generate, createUser } = await createProject(false)
  const old = 'SETTINGS allow_experimental_analyzer = 0'
  const views = `
  v('days', 'SELECT id, day FROM ${database}.events'),
  mv('old_huge', "SELECT id, toString((SELECT max(number) FROM numbers(1000000000000))) AS label FROM ${other}.remote ${old}"),
  mv('old_in', "SELECT id, 'old' AS label FROM ${database}.source WHERE id IN (SELECT id FROM ${database}.events WHERE day > '2020-01-01') ${old}"),
  mv('old_join', 'SELECT s.id AS id, toString(e.day) AS label FROM ${database}.source AS s INNER JOIN ${database}.events AS e ON s.id = e.id SETTINGS enable_analyzer = 0'),
  mv('old_view', 'SELECT s.id AS id, toString(d.day) AS label FROM ${database}.source AS s INNER JOIN ${database}.days AS d ON s.id = d.id ${old}'),`
  await generate(EVENTS, views)
  await run(['migrate', '--apply'])
  await db.command(`INSERT INTO ${database}.events VALUES (1, today(), 1, 1)`)
  await db.command(`INSERT INTO ${database}.source VALUES (1)`)
  expect(await db.query(`SELECT count() AS n FROM ${database}.target`)).toEqual([{ n: 3 }])
  expect(await json(['check', '--only-views'])).toMatchObject({ ok: true, views: { checked: 5, broken: [], notChecked: [] } })
  const locked = await createUser('locked', 'allow_experimental_analyzer = 1 READONLY', [`SELECT ON ${database}.*`, `SELECT ON ${other}.*`, 'SELECT ON system.data_skipping_indices', 'SELECT ON system.projections'])
  expect(await json(['check'], { user: locked, check: { failOnDrift: false } })).toMatchObject({ ok: true, views: { broken: [] } })

  await generate(DAY_REMOVED, views)
  await run(['migrate', '--apply', '--allow-destructive'])
  const broken = (error: string) => ({
    checked: 5, notChecked: [],
    broken: ['days', 'old_in', 'old_join', 'old_view'].map((name) => ({ view: `${database}.${name}`, error: expect.stringContaining(error) })),
  })
  expect((await json(['check', '--only-views'], { exitCode: 1 })).views).toEqual(broken('day'))
  await db.command(`DROP TABLE ${database}.events`)
  expect((await json(['check', '--only-views'], { exitCode: 1 })).views).toEqual(broken('events'))
}, 180_000)

test('a table that has replaced a view is found, unless the user may not read it', async () => {
  const { database, other, json, createUser } = await createProject()
  const user = await createUser('one_table', '', [`SELECT ON ${database}.source`])
  const only = (names: string[], options: object) => json(['check', '--only-views'], { exitCode: 1, ...options })
    .then(({ views }) => names.map((name) => [...views.broken, ...views.notChecked].find(({ view }) => view === `${database}.${name}`)))
  const error = (kind: string) => `The server has another object, such as a table, instead of this ${kind}.`
  for (const [name, kind] of [['ids', 'VIEW'], ['labels', 'VIEW'], ['days', 'VIEW'], ['labels_join', 'VIEW']]) await db.command(`DROP ${kind} ${database}.${name} SYNC`)
  await db.command(`CREATE TABLE ${database}.ids (id UInt64) ENGINE = MergeTree ORDER BY id`)
  await db.command(`CREATE TABLE ${database}.labels (id UInt64, label String) ENGINE = MergeTree ORDER BY id`)
  await db.command(`CREATE MATERIALIZED VIEW ${database}.days TO ${other}.remote AS SELECT id FROM ${database}.source`)
  await db.command(`CREATE VIEW ${database}.labels_join AS SELECT {id:UInt64} AS id`)

  const replaced = [
    { view: `${database}.ids`, error: error('view') },
    { view: `${database}.labels`, error: error('materialized view') },
    { view: `${database}.days`, error: error('view') },
    { view: `${database}.labels_join`, error: error('materialized view') },
  ]
  expect(await only(['ids', 'labels', 'days', 'labels_join'], {})).toEqual(replaced)
  expect(await only(['ids', 'labels'], { user })).toMatchObject([{ reason: 'access_denied' }, { reason: 'access_denied' }])
  const old = await createUser('old', 'allow_experimental_analyzer = 0', [`SHOW DATABASES ON ${database}.*`])
  expect(await only(['by_column'], { user: old })).toMatchObject([{ reason: 'access_denied' }])
  expect(await json(['check'], { exitCode: 1 })).toMatchObject({ failedChecks: ['schema_drift', 'broken_views'], views: { checked: 15 } })
}, 180_000)

test('the query cache and the limit of a user do not hide that a view was created or replaced', async () => {
  const { database, other, json, createUser } = await createProject()
  const user = await createUser('cached', "limit = 1, use_query_cache = 1, query_cache_nondeterministic_function_handling = 'ignore', query_cache_system_table_handling = 'save'", [`SELECT ON ${database}.*`, `SELECT ON ${other}.*`, `dictGet ON ${database}.*`])
  const broken = async (exitCode: number) => (await json(['check', '--only-views'], { user, exitCode })).views.broken
  await db.command(`DROP VIEW ${database}.days_in SYNC`)
  expect(await broken(1)).toMatchObject([{ view: `${database}.days_in`, error: expect.stringContaining('days_in') }])
  await db.command(`CREATE VIEW ${database}.days_in AS SELECT id FROM ${database}.source`)
  expect(await broken(0)).toEqual([])
  await db.command(`DROP VIEW ${database}.days_in SYNC`)
  await db.command(`CREATE TABLE ${database}.days_in (input String EPHEMERAL, id UInt64 MATERIALIZED length(input)) ENGINE = MergeTree ORDER BY id`)
  expect(await broken(1)).toMatchObject([{ view: `${database}.days_in`, error: expect.stringContaining('another object') }])

  const all = [`SELECT ON ${database}.*`, `SELECT ON ${other}.*`, 'SELECT ON system.data_skipping_indices', 'SELECT ON system.projections']
  const partial = await createUser('partial', "max_result_rows = 1, result_overflow_mode = 'break', max_block_size = 1", all)
  expect(await json(['check', '--only-views'], { user: partial, exitCode: 1 })).toMatchObject({ failedChecks: ['views_not_checked'], views: { broken: [] } })
  const locked = await createUser('locked', 'limit = 1 READONLY', all)
  const { ok, views } = await json(['check'], { user: locked, check: { failOnDrift: false } })
  expect([ok, views.checked, views.notChecked[0].reason]).toEqual([true, 0, 'settings_locked'])
}, 180_000)

test('a project without views passes', async () => {
  const { json } = await createProject(false)
  expect(await json(['check'])).toMatchObject({ ok: true, views: { checked: 0, broken: [], notChecked: [] } })
}, 180_000)

test('an IN subquery is not run, and a break inside it is found', async () => {
  const { database, run, json, generate } = await createProject(false)
  const views = `
  v('in_function', 'SELECT id FROM ${database}.source WHERE id IN (SELECT number FROM numbers(10) WHERE sleepEachRow(0.001) = 0)'),
  mv('in_full', "SELECT id, toString((SELECT throwIf(count() < 10) FROM numbers(100))) AS label FROM ${database}.source WHERE id IN (SELECT number FROM numbers(10) WHERE sleepEachRow(0.001) = 0) SETTINGS allow_experimental_analyzer = 0"),
  mv('in_label', 'SELECT id, toString(id) AS label FROM ${database}.source WHERE id IN (SELECT number FROM numbers(10) WHERE sleepEachRow(0.001) = 0)'),
  v('in_function_columns', 'SELECT id, price FROM ${database}.events WHERE id IN (SELECT number FROM numbers(10) WHERE sleepEachRow(0.001) = 0)'),
  v('in_join', 'SELECT id FROM ${database}.source WHERE id IN (SELECT s.id FROM ${database}.source AS s INNER JOIN ${database}.events AS e ON s.id = e.amount)'),`
  await generate(EVENTS, views)
  await run(['migrate', '--apply'])
  await db.command(`INSERT INTO ${database}.source VALUES (1)`)
  await db.command(`INSERT INTO ${database}.events VALUES (1, today(), 1, 1)`)
  expect(await json(['check', '--only-views'])).toMatchObject({ ok: true, views: { checked: 5, broken: [] } })
  await db.command('SYSTEM FLUSH LOGS')
  expect(await db.query(`SELECT countIf(query LIKE 'EXPLAIN%') > 2 AS explained, sum(ProfileEvents['SleepFunctionCalls']) AS calls FROM system.query_log WHERE type = 'QueryFinish' AND query LIKE '%${database}%' AND match(query, 'in_function|sleepEachRow')`)).toEqual([{ explained: 1, calls: 0 }])

  await generate(DAY_REMOVED, views)
  await run(['migrate', '--apply', '--allow-destructive'])
  expect((await json(['check', '--only-views'], { exitCode: 1 })).views.broken).toEqual([{ view: `${database}.in_join`, error: expect.stringContaining('supertype') }])
}, 180_000)

test("the checking user's own settings and limits never lead to a wrong verdict", async () => {
  const { database, json, generate, run, createUser } = await createProject(false)
  // The subqueries fail when they are shortened. The first one reads and groups more rows than the capped users may.
  const zone = "(SELECT if(max(number) > 10, 'UTC', 'x') FROM numbers(1000))"
  const views = `
  v('counted', 'SELECT id, (SELECT throwIf(count() < 900000) FROM (SELECT number FROM numbers(1000000) GROUP BY number)) AS n FROM ${database}.source'),
  v('zone_join', "SELECT s.id AS id, toDateTime(s.id, ${zone}) AS time FROM ${database}.source AS s INNER JOIN ${database}.events AS e ON s.id = e.amount"),
  mv('zone_label', "SELECT id, 'x' AS label FROM ${database}.source WHERE toDateTime(id, ${zone}) > 0"),`
  await generate(EVENTS, views)
  await run(['migrate', '--apply'])
  const user = (name: string, settings: string) => createUser(name, settings, [`SELECT, SHOW ON ${database}.*`])
  const free = [
    undefined, await user('subcolumns', 'describe_include_subcolumns = 1'), await user('force', "force_primary_key = 1, force_index_by_date = 1, force_optimize_projection = 1, force_optimize_projection_name = 'p', force_optimize_skip_unused_shards = 1"),
    await user('rows', "max_rows_to_read = 10000, read_overflow_mode = 'break'"), await user('bytes', 'max_bytes_to_read = 10000'),
    await user('time_cap', 'max_execution_time MAX 30'), await user('time_min', 'max_execution_time MIN 90'),
  ]
  const capped = [await user('capped', 'max_rows_to_read = 10000 MAX 10000'), await user('capped_break', "max_rows_to_read = 10000 MAX 10000, read_overflow_mode = 'break'"), await user('groups', "max_rows_to_group_by = 10000, group_by_overflow_mode = 'break'")]
  const locked = [await user('index', "force_data_skipping_indices = 'idx'"), await user('endless', 'max_execution_time = 0 CONST'), await user('partial', "max_rows_to_read = 10000 MAX 10000, read_overflow_mode = 'break' CONST")]
  const notConfirmed = { view: `${database}.counted`, reason: 'server_error', error: expect.stringMatching(/Not confirmed: .*rows/) }
  for (const user of free) expect(await json(['check', '--only-views'], { user })).toMatchObject({ ok: true, views: { checked: 3, broken: [], notChecked: [] } })
  for (const user of capped) {
    expect(await json(['check', '--only-views'], { user, exitCode: 1 })).toMatchObject({ failedChecks: ['views_not_checked'], views: { checked: 2, broken: [], notChecked: [notConfirmed] } })
  }
  for (const user of locked) expect((await json(['check', '--only-views'], { user, exitCode: 1 })).error.message).toContain('max_execution_time')

  await generate(DAY_REMOVED, views)
  await run(['migrate', '--apply', '--allow-destructive'])
  const broken = [{ view: `${database}.zone_join`, error: expect.stringContaining('common type') }]
  for (const user of [...free, ...capped]) {
    expect((await json(['check', '--only-views'], { user, exitCode: 1 })).views).toEqual(capped.includes(user as never) ? { checked: 2, broken, notChecked: [notConfirmed] } : { checked: 3, broken, notChecked: [] })
  }
}, 180_000)

test('a view that a pending migration creates is not broken', async () => {
  const { database, json, generate } = await createProject()
  await generate(EVENTS, `v('later', 'SELECT id FROM ${database}.events'),`)
  const payload = await json(['check'], { check: { failOnPending: false, failOnDrift: false } })
  expect(payload).toMatchObject({ ok: true, pendingCount: 1, views: { broken: [] } })
  expect(payload.views.notChecked).toContainEqual({ view: `${database}.later`, reason: 'not_created', error: expect.stringContaining('later') })
}, 180_000)

test('--only-views passes despite pending migrations and drift, and finds a target without an output column', async () => {
  const { database, dir, json } = await createProject()
  await writeFile(join(dir, 'chkit/migrations/29990101000000_pending.sql'), 'SELECT 1;\n')
  await db.command(`ALTER TABLE ${database}.source ADD COLUMN extra UInt8`)
  expect(await json(['check', '--only-views'])).toMatchObject({ ok: true, views: { checked: 15, broken: [] } })
  expect((await json(['check'], { exitCode: 1 })).failedChecks).toEqual(['pending_migrations', 'schema_drift'])

  await db.command(`ALTER TABLE ${database}.target RENAME COLUMN label TO text`)
  const { broken } = (await json(['check', '--only-views'], { exitCode: 1 })).views
  expect(broken).toEqual(['labels', 'labels_join', 'labels_refresh'].map((name) => ({
    view: `${database}.${name}`,
    error: `Its target ${database}.target has no column "label": an insert loses the value, a refresh fails.`,
  })))
}, 180_000)

test('a view whose subquery picks the table or the aggregate function passes until a column it reads is dropped', async () => {
  const { database, run, json, generate } = await createProject(false)
  // Only the last row has names that work, and a shortened subquery does not reach it.
  await db.command(`CREATE TABLE ${database}.names (n UInt64, tables String, fn String) ENGINE = MergeTree ORDER BY n`)
  await db.command(`INSERT INTO ${database}.names SELECT number, if(number = 49999, '^events$', '^source$'), if(number = 49999, 'max', 'sum') FROM numbers(50000)`)
  const views = `
  v('fixed_function', "WITH 'max' AS fn SELECT (SELECT max(number) FROM numbers(1000000000000)) AS n, arrayReduce(fn, [id]) AS x, day FROM ${database}.events"),
  v('fixed_table', "SELECT (SELECT max(number) FROM numbers(1000000000000)) AS n, day FROM merge('${database}', '^events$')"),
  v('fixed_table_unquoted', "SELECT (SELECT max(number) FROM numbers(1000000000000)) AS n, day FROM merge(${database}, '^events$')"),
  v('picked_function', "WITH assumeNotNull((SELECT argMax(fn, n) FROM ${database}.names)) AS fn SELECT arrayReduce(if(fn = '', 'max', fn), [toString(day)]) AS x FROM ${database}.events"),
  v('picked_table', "SELECT day FROM merge('${database}', (SELECT argMax(tables, n) FROM ${database}.names))"),
  v('picked_table_chain', 'SELECT day FROM ${database}.picked_table'),
  v('picked_table_filter', 'SELECT day FROM ${database}.picked_table WHERE day > {day:Date}'),
  mv('picked_state', "WITH assumeNotNull((SELECT argMax(fn, n) FROM ${database}.names)) AS fn SELECT id, arrayReduce(if(fn = 'sum', 'maxState', 'sumState'), [id]) AS price FROM ${database}.source", { to: { database, name: 'states' } }),
  mv('picked_table_old', "SELECT s.id AS id, toString(m.day) AS label FROM ${database}.source AS s INNER JOIN merge('${database}', (SELECT argMax(tables, n) FROM ${database}.names)) AS m ON s.id = m.id SETTINGS allow_experimental_analyzer = 0", { refresh: { every: '1 YEAR', append: true } }),`
  await generate(EVENTS, views)
  await run(['migrate', '--apply'])
  await db.command(`INSERT INTO ${database}.events VALUES (1, today(), 1, 1)`)
  await db.command(`INSERT INTO ${database}.source VALUES (1)`)
  await db.command(`SYSTEM REFRESH VIEW ${database}.picked_table_old`)
  await db.command(`SYSTEM WAIT VIEW ${database}.picked_table_old`)
  expect(await db.query(`SELECT count() > 0 AS filled FROM ${database}.target`)).toEqual([{ filled: 1 }])
  expect(await db.query(`SELECT toUInt32(sumMerge(price)) AS price FROM ${database}.states`)).toEqual([{ price: 1 }])
  expect(await json(['check', '--only-views'])).toMatchObject({ ok: true, views: { checked: 9, broken: [], notChecked: [] } })

  await generate(DAY_REMOVED, views)
  await run(['migrate', '--apply', '--allow-destructive'])
  expect((await json(['check', '--only-views'], { exitCode: 1 })).views).toEqual({
    checked: 9, notChecked: [],
    broken: ['fixed_function', 'fixed_table', 'fixed_table_unquoted', 'picked_function', 'picked_table', 'picked_table_chain', 'picked_table_filter', 'picked_table_old'].map((name) => ({ view: `${database}.${name}`, error: expect.stringContaining('day') })),
  })
}, 180_000)

test('a materialized view is broken when no insert or refresh can convert its output to the target type', async () => {
  const { database, run, json, generate, createUser } = await createProject(false)
  const refresh = { every: '1 YEAR', append: true }
  // The column's type in source and target, the source's new type, a value of it, and the refresh.
  const cases: Record<string, [string, string, string, object?]> = {
    array: ['UInt64', 'Array(UInt64)', '[1]'],
    enum_moved: ["Enum8('a' = 1, 'b' = 2)", "Enum8('b' = 1, 'a' = 2)", "'a'"],
    enum_more: ["Enum8('a' = 1)", "Enum8('a' = 1, 'b' = 2)", "'a'"],
    low_cardinality: ['String', 'LowCardinality(Nullable(String))', "'a'"],
    map: ['Map(String, UInt8)', 'String', "'{}'"],
    nullable: ['UInt64', 'Nullable(UInt64)', '1'],
    refresh_array: ['UInt64', 'Array(UInt64)', '[1]', refresh],
    refresh_nullable: ['UInt64', 'Nullable(UInt64)', 'NULL', refresh],
    state: ['AggregateFunction(sum, UInt64)', 'AggregateFunction(sum, UInt32)', 'arrayReduce(\'sumState\', [1::UInt32])'],
    text: ['UInt64', 'String', "'1'"],
    tuple: ['Tuple(UInt8, String)', 'Tuple(UInt8)', 'tuple(1)'],
  }
  await generate(EVENTS, Object.entries(cases).map(([name, [type, , , schedule]]) => `
  t('${name}_source', [{ name: 'v', type: ${JSON.stringify(type)} }]),
  t('${name}_target', [{ name: 'v', type: ${JSON.stringify(type)} }]),
  mv('${name}', 'SELECT id, v FROM ${database}.${name}_source', { to: { database, name: '${name}_target' }, refresh: ${JSON.stringify(schedule)} }),`).join('') + `
  t('pair', [{ name: 'a', type: 'UInt64' }, { name: 'b', type: 'UInt64', nullable: true }]),
  t('pair_target', [{ name: 'a', type: 'AggregateFunction(sum, UInt64)' }, { name: 'b', type: 'AggregateFunction(sum, Nullable(UInt64))' }]),
  t('keyed', [{ name: 'v', type: 'UInt64' }]),
  t('keyed_target', [{ name: 'v', type: 'UInt64' }, { name: 'm', type: 'Map(UInt64, UInt8)' }]),
  t('scale_source', []),
  t('scale_target', [{ name: 'v', type: 'AggregateFunction(sum, Decimal(18, 2))' }]),
  mv('scale', 'SELECT id, sumState(toDecimal64(id, if((SELECT max(number) FROM numbers(1, 1000000)) = 1, 0, 2))) AS v FROM ${database}.scale_source GROUP BY id', { to: { database, name: 'scale_target' } }),
  mv('two_errors', 'SELECT s.id AS id, s.v AS v, map(p.a, 1) AS m FROM ${database}.keyed AS s LEFT JOIN ${database}.pair AS p ON s.id = p.id', { to: { database, name: 'keyed_target' } }),
  mv('two_states', 'SELECT s.id AS id, sumState(p.a) AS a, sumState(p.b) AS b FROM ${database}.source AS s LEFT JOIN ${database}.pair AS p ON s.id = p.id GROUP BY id', { to: { database, name: 'pair_target' } }),`)
  await run(['migrate', '--apply'])
  expect(await json(['check'])).toMatchObject({ ok: true, views: { checked: 14, broken: [] } })

  // A shortened subquery gives scale another type, and this user may not run it in full.
  await db.command(`INSERT INTO ${database}.scale_source SELECT 1`)
  const rows = await createUser('rows', 'max_rows_to_read = 10000', [`SELECT, SHOW ON ${database}.*`])
  expect(await json(['check', '--only-views'], { user: rows })).toMatchObject({ ok: true, views: { checked: 14, broken: [] } })
  await db.command(`DROP TABLE ${database}.scale_target SYNC`)
  await db.command(`CREATE TABLE ${database}.scale_target (id UInt64, v AggregateFunction(sum, Decimal(18, 3))) ENGINE = MergeTree ORDER BY id`)
  await expect(db.command(`INSERT INTO ${database}.scale_source SELECT 1`)).rejects.toThrow('Decimal(18, 2)')

  const failing: { view: string; error: string }[] = []
  for (const [name, [type, changed, value, schedule]] of Object.entries(cases)) {
    const source = `${database}.${name}_source`
    await db.command(`DROP TABLE ${source} SYNC`)
    await db.command(`CREATE TABLE ${source} (id UInt64, v ${changed}) ENGINE = MergeTree ORDER BY id`)
    const write = db.command(`INSERT INTO ${source} SELECT 1, ${value}`)
      .then(() => schedule && db.command(`SYSTEM REFRESH VIEW ${database}.${name}`))
      .then(() => schedule && db.command(`SYSTEM WAIT VIEW ${database}.${name}`))
    if (await write.then(() => false, () => true)) {
      failing.push({ view: `${database}.${name}`, error: `Its target ${database}.${name}_target cannot store column "v" (${changed} does not convert to ${type}): every insert or refresh fails.` })
    }
  }
  expect(failing.map(({ view }) => view.split('.')[1])).toEqual(['array', 'enum_moved', 'map', 'refresh_array', 'state', 'tuple'])

  // Each value of join_use_nulls fails in its own way: two_states on b, then on a, and two_errors on v, then on a Nullable map key.
  for (const [name, columns] of [['pair', 'a UInt64, b UInt64'], ['keyed', 'v Array(UInt64)']]) {
    await db.command(`DROP TABLE ${database}.${name} SYNC`)
    await db.command(`CREATE TABLE ${database}.${name} (id UInt64, ${columns}) ENGINE = MergeTree ORDER BY id`)
  }
  for (const join_use_nulls of [0, 1] as const) {
    for (const insert of ['source SELECT 1', 'keyed SELECT 1, [1]']) await expect(db.command(`INSERT INTO ${database}.${insert}`, { join_use_nulls })).rejects.toThrow()
  }
  failing.push(
    { view: `${database}.scale`, error: `Its target ${database}.scale_target cannot store column "v" (AggregateFunction(sum, Decimal(18, 2)) does not convert to AggregateFunction(sum, Decimal(18, 3))): every insert or refresh fails.` },
    { view: `${database}.two_errors`, error: `Its target ${database}.keyed_target cannot store column "v" (Array(UInt64) does not convert to UInt64): every insert or refresh fails.` },
    { view: `${database}.two_states`, error: `Its target ${database}.pair_target cannot store column "b" (AggregateFunction(sum, UInt64) does not convert to AggregateFunction(sum, Nullable(UInt64))): every insert or refresh fails.` },
  )
  failing.sort((a, b) => (a.view < b.view ? -1 : 1))

  // A SELECT may not read a Kafka table, so EXPLAIN fails on this working view.
  await db.command(`DROP TABLE ${database}.nullable_source SYNC`)
  await db.command(`CREATE TABLE ${database}.nullable_source (id UInt64, v Nullable(UInt64)) ENGINE = Kafka('kafka:9092', '${database}', '${database}', 'JSONEachRow')`)
  const locked = await createUser('locked', 'join_use_nulls = 0 MAX 0', [`SELECT, SHOW ON ${database}.*`])
  for (const user of [undefined, locked]) {
    expect((await json(['check', '--only-views'], { user, exitCode: 1 })).views).toEqual({ checked: 14, broken: failing, notChecked: [] })
  }
}, 180_000)

test('a view with parameters is broken only by an error that no value of them avoids', async () => {
  const { database, createUser } = await createProject(false)
  const events = `FROM ${database}.events`
  const valuesOnlyFilter: Record<string, string> = {
    array: `SELECT id, day ${events} WHERE id IN {ids:Array(UInt64)}`,
    branch_apart: `SELECT if(id = 1, id, amount) AS value, day ${events} WHERE id = {id:UInt64}`,
    page: `SELECT id, day ${events} WHERE id BETWEEN {low:UInt64} AND {high:UInt64} ORDER BY id LIMIT {limit:UInt64} OFFSET {offset:UInt64}`,
    table: `SELECT s.id FROM ${database}.source AS s INNER JOIN ${database}.gone AS g ON s.id = g.id WHERE s.id = {id:UInt64}`,
    types: `SELECT id, sum(amount) AS total ${events} WHERE id IN (SELECT id ${events} WHERE id > {least:UInt64}) AND day > {day:Date} AND toString(id) != {name:Enum8('}' = 1)} AND toDecimal64(id, 2) < {price:Decimal(18, 2)} AND (id, 1) != {pair:Tuple(UInt64, UInt8)} AND id != {maybe:Nullable(UInt64)} GROUP BY id`,
  }
  const valueCanDecide: Record<string, [string, string]> = {
    alias: [`SELECT sum(tupleElement(('a', 2), 1 + second)) AS total ${events} WHERE (({n:UInt8} = 1) AS second) OR id = 0`, 'n = 1'],
    // Its name is also a keyword, and chain_picks calls it without its database.
    offset: [`SELECT if({flag:UInt8} = 1, id, gone) AS id ${events}`, 'flag = 1'],
    chain: [`SELECT id FROM ${database}.array(ids = {ids:Array(UInt64)})`, 'ids = [1]'],
    chain_picks: [`SELECT id FROM offset(flag = {flag:UInt8})`, 'flag = 1'],
    column: [`SELECT {name:Identifier} ${events}`, "name = 'id'"],
    fold: [`SELECT id ${events} WHERE {every:UInt8} OR id = toString(id)`, 'every = 1'],
    join: [`SELECT s.id AS id FROM ${database}.source AS s INNER JOIN ${database}.source AS t ON s.id = t.id AND t.id = {id:UInt64}`, 'id = 1'],
    merge: [`SELECT day FROM merge('${database}', {tables:String})`, "tables = '^events$'"],
    text: [`SELECT id ${events} WHERE day = {day:String}`, "day = '2026-01-01'"],
    tuple: [`SELECT sum(tupleElement(('a', 2), 1 + ({n:UInt8} = 1))) AS total`, 'n = 1'],
    type: [`SELECT JSONExtract('{}', {type:String}) AS v, v.a AS a`, "type = 'Tuple(a UInt8)'"],
  }
  await db.command(`CREATE TABLE ${database}.gone (id UInt64) ENGINE = MergeTree ORDER BY id`)
  const queries = { ...valuesOnlyFilter, ...Object.fromEntries(Object.entries(valueCanDecide).map(([name, [as]]) => [name, as])) }
  const inside = createLiveExecutor({ ...LOCAL_STACK_ENV, clickhouseDatabase: database })
  cleanups.push(() => inside.close())
  for (const [name, as] of Object.entries(queries)) await inside.command(`CREATE VIEW ${database}.${name} AS ${as}`)
  for (const [name, [, value]] of Object.entries(valueCanDecide)) await inside.query(`SELECT * FROM ${database}.${name}(${value})`)
  const views = Object.entries(queries).map(([name, as]) => view({ database, name, as }))
  const notChecked = Object.keys(valueCanDecide).sort().map((name) => ({ view: `${database}.${name}`, reason: 'parameterized' }))
  expect(await checkViews(inside, views)).toEqual({ checked: 5, broken: [], notChecked })

  await db.command(`DROP TABLE ${database}.gone`)
  await db.command(`ALTER TABLE ${database}.events DROP COLUMN day, MODIFY COLUMN amount String`)
  expect(await checkViews(inside, views)).toEqual({
    checked: 5, notChecked: [...notChecked.filter((entry) => entry.view !== `${database}.text`), { view: `${database}.types`, reason: 'parameterized' }],
    broken: Object.entries({ array: 'day', branch_apart: 'day', page: 'day', table: 'gone', text: 'day' }).map(([name, error]) => ({ view: `${database}.${name}`, error: expect.stringContaining(error) })),
  })

  const verdictOfPage = async (name: string, settings: string, grants: string[]) => {
    const { username, password } = await createUser(name, settings, grants)
    const executor = createLiveExecutor({ ...LOCAL_STACK_ENV, clickhouseUser: username, clickhousePassword: password })
    return checkViews(executor, views.filter((definition) => definition.name === 'page')).finally(() => executor.close())
  }
  expect((await verdictOfPage('may_not_read', '', [`SHOW TABLES ON ${database}.*`])).notChecked).toMatchObject([{ reason: 'access_denied' }])
  const old = await verdictOfPage('old', 'allow_experimental_analyzer = 0', [`SELECT, SHOW ON ${database}.*`])
  const [effective] = await db.query<{ analyzer: boolean }>("SELECT getSetting('allow_experimental_analyzer') AS analyzer SETTINGS allow_experimental_analyzer = 0")
  if (effective?.analyzer) expect(old).toMatchObject({ broken: [{ error: expect.stringContaining('day') }], notChecked: [] })
  else expect(old).toMatchObject({ checked: 0, broken: [], notChecked: [{ reason: 'parameterized' }] })
}, 60_000)

test('a view stopped by a memory limit is tried again: a working one passes, a broken one is still found', async () => {
  const { database } = await createProject(false)
  // Planning these needs more than 50 MB for the constant array.
  const views = Object.entries({ works: 'id', broken: 'day' }).map(([name, column]) =>
    view({ database, name, as: `SELECT length(range(20000000)) AS n, ${column} FROM ${database}.events` }))
  for (const { name, as } of views) await db.command(`CREATE VIEW ${database}.${name} AS ${as}`)
  await db.command(`ALTER TABLE ${database}.events DROP COLUMN day`)
  let limit = 50_000_000
  const limited: typeof db = { ...db, query: (sql, settings) => db.query(sql, { ...settings, max_memory_usage: limit }) }

  const outOfMemory = (name: string) => ({ view: `${database}.${name}`, reason: 'server_error', error: expect.stringContaining('emory limit') })
  expect(await checkViews(limited, views, { wait: async () => {} })).toEqual({ checked: 0, broken: [], notChecked: [outOfMemory('broken'), outOfMemory('works')] })

  const lift = async () => { limit = 0 }
  expect(await checkViews(limited, views, { wait: lift })).toEqual({
    checked: 2, broken: [{ view: `${database}.broken`, error: expect.stringContaining('day') }], notChecked: [],
  })
})

test('a memory limit at any query of a target check leads to a new attempt, never to a wrong verdict', async () => {
  const { database } = await createProject(false)
  // A shortened subquery gives v another type, so only the full query decides.
  const as = `SELECT id, sumState(toDecimal64(id, if((SELECT max(number) FROM numbers(1, 1000000)) = 1, 0, 2))) AS v FROM ${database}.source GROUP BY id`
  const target = (name: string, scale: number) => db.command(`CREATE TABLE ${database}.${name}_target (id UInt64, v AggregateFunction(sum, Decimal(18, ${scale}))) ENGINE = MergeTree ORDER BY id`)
  for (const name of ['works', 'broken']) {
    await target(name, 2)
    await db.command(`CREATE MATERIALIZED VIEW ${database}.${name} TO ${database}.${name}_target AS ${as}`)
  }
  await db.command(`DROP TABLE ${database}.broken_target SYNC`)
  await target('broken', 3)

  for (const name of ['works', 'broken']) {
    const verdict = {
      checked: 1, notChecked: [],
      broken: name === 'works' ? [] : [{ view: `${database}.broken`, error: expect.stringContaining('cannot store column "v"') }],
    }
    /** Checks the view while the queries that `stopped` selects by their position run out of memory. */
    const check = async (stopped: (position: number) => boolean) => {
      let queries = 0
      const limited: typeof db = {
        ...db,
        query: (sql, settings) => stopped(++queries) ? db.query('SELECT length(range(20000000))', { max_memory_usage: 1_000_000 }) : db.query(sql, settings),
      }
      const result = await checkViews(limited, [materializedView({ database, name, to: { database, name: `${name}_target` }, as })], { wait: async () => {} })
      return { result, queries }
    }
    const { result, queries } = await check(() => false)
    expect(result).toEqual(verdict)
    expect(queries).toBeGreaterThan(8)
    for (let stop = 1; stop <= queries; stop++) {
      expect((await check((position) => position === stop)).result, `query ${stop} stopped once`).toEqual(verdict)
      expect((await check((position) => position >= stop)).result, `stopped from query ${stop} on`).toEqual({
        checked: 0, broken: [], notChecked: [{ view: `${database}.${name}`, reason: 'server_error', error: expect.stringContaining('emory limit') }],
      })
    }
  }
}, 60_000)

test('a view whose external source is down or rejects the login is not checked, one whose source lacks the table is broken', async () => {
  const { database } = await createProject(false)
  const dictionary = async (name: string, source: string) => {
    await db.command(`CREATE DICTIONARY ${database}.${name}_source (id UInt64) PRIMARY KEY id SOURCE(${source}) LAYOUT(HASHED()) LIFETIME(0)`)
    return `${database}.${name}_source`
  }
  const clickhouse = (table: string, password: string) => `CLICKHOUSE(HOST '127.0.0.1' PORT 9000 USER '${LOCAL_STACK_ENV.clickhouseUser}' PASSWORD '${password}' DB '${database}' TABLE '${table}')`
  const down = "HOST '127.0.0.1' PORT 1 USER 'u' PASSWORD 'p' DB 'd'"
  await db.command(`CREATE TABLE ${database}.postgres_table (id UInt64) ENGINE = PostgreSQL('127.0.0.1:1', 'd', 't', 'u', 'p')`)
  const sources: Record<string, string> = {
    engine: `${database}.postgres_table`,
    login: await dictionary('login', clickhouse('source', 'wrong')),
    login_http: await dictionary('login_http', `HTTP(URL '${LOCAL_STACK_ENV.clickhouseUrl}/?user=${LOCAL_STACK_ENV.clickhouseUser}&password=wrong&query=SELECT+1' FORMAT 'TSV')`),
    mongo: await dictionary('mongo', `MONGODB(${down} COLLECTION 't')`),
    mysql: "mysql('127.0.0.1:1', 'd', 't', 'u', 'p')",
    no_table: await dictionary('no_table', clickhouse('gone', LOCAL_STACK_ENV.clickhousePassword)),
    postgres: "postgresql('127.0.0.1:1', 'd', 't', 'u', 'p')",
    postgres_dict: await dictionary('postgres', `POSTGRESQL(${down} TABLE 't')`),
    postgres_host: "postgresql('nohost.invalid:5432', 'd', 't', 'u', 'p')",
    remote: `remote('127.0.0.1:1', ${database}.source)`,
  }
  // With its columns named, ClickHouse creates a view without asking the source.
  const views = Object.entries(sources).map(([name, source]) => view({ database, name, as: `SELECT id FROM ${source}` }))
  for (const { name, as } of views) await db.command(`CREATE VIEW ${database}.${name} (id UInt64) AS ${as}`)

  const { checked, broken, notChecked } = await checkViews(db, views, { wait: async () => {} })
  expect({ checked, broken }).toEqual({ checked: 2, broken: [{ view: `${database}.no_table`, error: expect.stringContaining('gone') }] })
  expect(notChecked).toEqual(['login', 'login_http', 'mongo', 'mysql', 'postgres', 'postgres_dict', 'postgres_host', 'remote'].map((name) => ({
    view: `${database}.${name}`, reason: 'server_error',
    error: name.startsWith('login') ? expect.stringMatching(/^A source of this view rejects the login: [^\n]*Authentication failed[^\n]*$/) : expect.any(String),
  })))

  const reachedByFullRun = views.map(({ name, as }) => view({ database, name: `full_run_${name}`, as: `SELECT (SELECT throwIf(count() < 100, 'too\\nfew') FROM numbers(100)) AS id UNION ALL ${as}` }))
  for (const { name, as } of reachedByFullRun) await db.command(`CREATE VIEW ${database}.${name} (id UInt64) AS ${as}`)
  const full = await checkViews(db, reachedByFullRun, { wait: async () => {} })
  expect({ checked: full.checked, broken: full.broken }).toEqual({ checked: 2, broken: [{ view: `${database}.full_run_no_table`, error: expect.stringContaining('gone') }] })
  expect(full.notChecked).toEqual(notChecked.map((entry) => ({
    view: entry.view.replace('.', '.full_run_'), reason: 'server_error', error: expect.stringMatching(entry.view.includes('.login') ? /Not confirmed: .*Authentication failed/ : /Not confirmed: /),
  })))

  const retried: string[] = []
  for (const name of ['login', 'login_http', 'remote']) {
    await checkViews(db, views.filter((definition) => definition.name === name), { wait: async () => retried.push(name) })
  }
  expect(retried).toEqual(['remote', 'remote'])
}, 60_000)
