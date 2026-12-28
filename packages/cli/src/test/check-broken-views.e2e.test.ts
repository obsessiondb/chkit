import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'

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
  v('from_url', "SELECT id FROM url('http://localhost:1/ids.csv', 'CSV', 'id UInt64')"),
  v('from_dictionary', "SELECT dictGet('${database}.labels_dict', 'label', id) AS label FROM ${database}.source"),
  mv('labels', "SELECT id, 'x' AS label FROM ${database}.source"),
  mv('labels_join', 'SELECT s.id AS id, toString(e.day) AS label FROM ${database}.source AS s INNER JOIN ${database}.events AS e ON s.id = e.id'),
  mv('labels_refresh', "SELECT id, 'x' AS label FROM ${database}.ids", { refresh: { every: '1 YEAR', append: true } }),` : ''}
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

const names = (views: { view: string }[]) => views.map(({ view }) => view.split('.')[1])

test('without a check config, names exactly the views a migration broke, while drift stays clean', async () => {
  const { database, run, json, migrate, parameterized } = await createProject()
  await db.command(`INSERT INTO ${database}.events SELECT number, today(), 1, 1 FROM numbers(10)`)
  const rows = () => db.query(`SELECT count() AS n FROM ${database}.target`)
  const before = await rows()
  await migrate(DAY_REMOVED)

  const broken = ['all_events', 'days', 'days_chain', 'days_in', 'join_key', 'joined', 'labels_join', 'totals'].map((name) => ({
    view: `${database}.${name}`,
    error: expect.stringContaining(name === 'totals' ? 'String' : name === 'joined' ? 'Nullable' : name === 'join_key' ? 'common type' : 'day'),
  }))
  const views = { checked: 15, broken, notChecked: [parameterized] }
  const failed = { ok: false, failedChecks: ['broken_views'], drifted: false, pendingCount: 0, policy: { failOnBrokenViews: true }, views }
  expect(await json(['check'], { exitCode: 1 })).toMatchObject(failed)
  const text = await run(['check'], { exitCode: 1 })
  expect(text).toContain('Broken views: 8 (15 checked)\n')
  expect(text).toContain(`Views not checked: 1\n- ${database}.by_id: parameterized\n`)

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
  const { database, other, json, migrate, createUser, parameterized } = await createProject()
  // What check needs without this policy.
  const basic = [`SELECT ON ${database}.*`, `SHOW COLUMNS ON ${other}.*`, 'SELECT ON system.data_skipping_indices', 'SELECT ON system.projections']
  const all = [...basic, `SELECT ON ${other}.*`, `dictGet ON ${database}.*`, 'CREATE TEMPORARY TABLE, URL ON *.*']
  const users = {
    readonly: await createUser('readonly', 'readonly = 1', all),
    locked: await createUser('locked', 'max_threads = 2 CONST', all),
    time_capped: await createUser('time_capped', 'max_execution_time = 30 MAX 30', all),
    query_cache: await createUser('query_cache', "use_query_cache = 1, query_cache_nondeterministic_function_handling = 'ignore', query_cache_system_table_handling = 'ignore'", all),
    old_analyzer: await createUser('old_analyzer', 'allow_experimental_analyzer = 0', all),
  }
  const healthy = { ok: true, failedChecks: [], drifted: false, views: { checked: 15, broken: [], notChecked: [parameterized] } }
  const { readonly, ...others } = users
  for (const user of [undefined, ...Object.values(others)]) expect(await json(['check'], { user })).toMatchObject(healthy)
  // ClickHouse lets a readonly = 1 user read this view, but not call its table function.
  const fromUrl = { view: `${database}.from_url`, reason: 'access_denied', error: expect.stringContaining('readonly') }
  expect(await json(['check'], { user: readonly })).toMatchObject({ ...healthy, views: { checked: 14, broken: [], notChecked: [parameterized, fromUrl] } })

  const own = await json(['check'], { user: await createUser('basic', '', basic) })
  expect(own).toMatchObject({ ok: true, views: { checked: 12, broken: [] } })
  expect(own.views.notChecked).toMatchObject([
    parameterized,
    { view: `${database}.from_dictionary`, reason: 'access_denied', error: expect.stringContaining('dictGet') },
    { view: `${database}.from_url`, reason: 'access_denied', error: expect.any(String) },
    { view: `${database}.other_database`, reason: 'access_denied', error: expect.stringContaining('SELECT') },
  ])
  // SELECT on two tables: 26.12 also hides the query of a materialized view.
  const narrow = await json(['check', '--only-views'], { user: await createUser('narrow', '', [`SHOW TABLES ON ${database}.*`, `SELECT ON ${database}.source`, `SELECT ON ${database}.target`]) })
  expect(narrow).toMatchObject({ ok: true, views: { broken: [] } })
  expect(narrow.views.notChecked).toContainEqual({ view: `${database}.days`, reason: 'access_denied', error: expect.any(String) })

  // A user without the read limits gets every view with an error of its own, not the one that only reads a broken view.
  await migrate(DAY_REMOVED)
  expect(names((await json(['check'], { user: users.time_capped, exitCode: 1 })).views.broken)).toEqual(['all_events', 'days', 'days_chain', 'days_in', 'join_key', 'joined', 'labels_join', 'totals'])
  for (const user of [users.readonly, users.locked]) {
    expect(names((await json(['check'], { user, exitCode: 1 })).views.broken)).toEqual(['all_events', 'days', 'days_in', 'labels_join', 'totals'])
  }
}, 180_000)

test('a project without views passes', async () => {
  const { json } = await createProject(false)
  expect(await json(['check'])).toMatchObject({ ok: true, views: { checked: 0, broken: [], notChecked: [] } })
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
