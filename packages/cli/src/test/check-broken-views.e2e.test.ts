import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'
import { view } from '@chkit/core'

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
  v('by_id', 'SELECT id FROM ${database}.events WHERE id = {id:UInt64}'),
  v('other_database', 'SELECT id FROM ${other}.remote'),
  v('from_dictionary', "SELECT dictGet('${database}.labels_dict', 'label', id) AS label FROM ${database}.source"),
  mv('labels', "SELECT id, 'x' AS label FROM ${database}.source"),
  mv('labels_join', 'SELECT s.id AS id, toString(e.day) AS label FROM ${database}.source AS s INNER JOIN ${database}.events AS e ON s.id = e.id'),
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
    parameterized: { view: `${database}.by_id`, reason: 'parameterized' },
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

  const broken = ['all_events', 'days', 'days_chain', 'days_in', 'join_key', 'joined', 'labels_join', 'totals'].map((name) => ({
    view: `${database}.${name}`,
    error: expect.stringContaining(name === 'totals' ? 'String' : name === 'joined' ? 'Nullable' : name === 'join_key' ? 'common type' : 'day'),
  }))
  const views = { checked: 14, broken, notChecked: [parameterized, ...hidden] }
  const failed = { ok: false, failedChecks: ['broken_views'], drifted: false, pendingCount: 0, policy: { failOnBrokenViews: true }, views }
  expect(await json(['check'], { exitCode: 1 })).toMatchObject(failed)
  const text = await run(['check'], { exitCode: 1 })
  expect(text).toContain('Broken views: 8 (14 checked)\n')
  expect(text).toContain(`Views not checked: 3\n- ${database}.by_id: parameterized\n- ${database}.secret_key: hidden_secret\n`)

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
  const healthy = { ok: true, failedChecks: [], drifted: false, views: { checked: 14, broken: [], notChecked: [parameterized, ...hidden] } }
  for (const user of [undefined, capped, cached]) expect(await json(['check'], { user })).toMatchObject(healthy)

  const readonly = await createUser('readonly', 'readonly = 1', all)
  const { ok, views } = await json(['check'], { user: readonly })
  expect([ok, views.checked, views.broken, views.notChecked.length]).toEqual([true, 0, [], 17])
  expect(views.notChecked[0]).toEqual({ view: `${database}.all_events`, reason: 'settings_locked', error: expect.stringContaining('readonly = 2') })
  expect((await run(['check'], { user: readonly })).match(/settings_locked/g)).toHaveLength(1)
  expect((await json(['check', '--only-views'], { user: readonly, exitCode: 1 })).error.message).toContain('readonly = 2')

  const own = await json(['check'], { user: await createUser('basic', '', basic) })
  expect(own).toMatchObject({ ok: true, views: { checked: 12, broken: [] } })
  expect(own.views.notChecked).toMatchObject([
    parameterized,
    { view: `${database}.from_dictionary`, reason: 'access_denied', error: expect.stringContaining('dictGet') },
    { view: `${database}.other_database`, reason: 'access_denied', error: expect.stringContaining('SELECT') },
    ...hidden,
  ])
  // SELECT on two tables: 26.12 also hides the query of a materialized view.
  const narrow = await json(['check', '--only-views'], { user: await createUser('narrow', '', [`SHOW TABLES ON ${database}.*`, `SELECT ON ${database}.source`, `SELECT ON ${database}.target`]) })
  expect(narrow).toMatchObject({ ok: true, views: { broken: [] } })
  expect(narrow.views.notChecked).toContainEqual({ view: `${database}.days`, reason: 'access_denied', error: expect.any(String) })

  await migrate(DAY_REMOVED)
  expect((await json(['check'], { user: capped, exitCode: 1 })).views.broken).toHaveLength(8)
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
  const locked = await createUser('locked', 'allow_experimental_analyzer = 1 READONLY', [`SELECT ON ${database}.*`, `SELECT ON ${other}.*`])
  expect(await json(['check', '--only-views'], { user: locked })).toMatchObject({ ok: true, views: { broken: [] } })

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

test('a project without views passes', async () => {
  const { json } = await createProject(false)
  expect(await json(['check'])).toMatchObject({ ok: true, views: { checked: 0, broken: [], notChecked: [] } })
}, 180_000)

test('an IN subquery is not run, and a break inside it is found', async () => {
  const { database, run, json, generate } = await createProject(false)
  const views = `
  v('in_function', 'SELECT id FROM ${database}.source WHERE id IN (SELECT number FROM numbers(10) WHERE sleepEachRow(0.001) = 0)'),
  v('in_join', 'SELECT id FROM ${database}.source WHERE id IN (SELECT s.id FROM ${database}.source AS s INNER JOIN ${database}.events AS e ON s.id = e.amount)'),`
  await generate(EVENTS, views)
  await run(['migrate', '--apply'])
  await db.command(`INSERT INTO ${database}.source VALUES (1)`)
  expect(await json(['check', '--only-views'])).toMatchObject({ ok: true, views: { checked: 2, broken: [] } })
  await db.command('SYSTEM FLUSH LOGS')
  expect(await db.query(`SELECT countIf(query LIKE 'EXPLAIN%') > 0 AS explained, sum(ProfileEvents['SleepFunctionCalls']) AS calls FROM system.query_log WHERE type = 'QueryFinish' AND query LIKE '%${database}.in_function%'`)).toEqual([{ explained: 1, calls: 0 }])

  await generate(DAY_REMOVED, views)
  await run(['migrate', '--apply', '--allow-destructive'])
  expect((await json(['check', '--only-views'], { exitCode: 1 })).views.broken).toEqual([{ view: `${database}.in_join`, error: expect.stringContaining('supertype') }])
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
  expect(await json(['check', '--only-views'])).toMatchObject({ ok: true, views: { checked: 14, broken: [] } })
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
  mv('picked_table_old', "SELECT s.id AS id, toString(m.day) AS label FROM ${database}.source AS s INNER JOIN merge('${database}', (SELECT argMax(tables, n) FROM ${database}.names)) AS m ON s.id = m.id SETTINGS allow_experimental_analyzer = 0", { refresh: { every: '1 YEAR', append: true } }),`
  await generate(EVENTS, views)
  await run(['migrate', '--apply'])
  await db.command(`INSERT INTO ${database}.events VALUES (1, today(), 1, 1)`)
  await db.command(`INSERT INTO ${database}.source VALUES (1)`)
  await db.command(`SYSTEM REFRESH VIEW ${database}.picked_table_old`)
  await db.command(`SYSTEM WAIT VIEW ${database}.picked_table_old`)
  expect(await db.query(`SELECT count() > 0 AS filled FROM ${database}.target`)).toEqual([{ filled: 1 }])
  expect(await json(['check', '--only-views'])).toMatchObject({ ok: true, views: { checked: 7, broken: [], notChecked: [] } })

  await generate(DAY_REMOVED, views)
  await run(['migrate', '--apply', '--allow-destructive'])
  expect((await json(['check', '--only-views'], { exitCode: 1 })).views).toEqual({
    checked: 7, notChecked: [],
    broken: ['fixed_function', 'fixed_table', 'fixed_table_unquoted', 'picked_function', 'picked_table', 'picked_table_chain', 'picked_table_old'].map((name) => ({ view: `${database}.${name}`, error: expect.stringContaining('day') })),
  })
}, 180_000)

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
