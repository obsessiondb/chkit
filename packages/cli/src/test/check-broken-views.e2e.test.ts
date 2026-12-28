import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'

import { CORE_ENTRY, createLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic, runCli } from './e2e-testkit.js'

const db = createLiveExecutor(LOCAL_STACK_ENV)
const database = createPrefix('broken_views')
const user = `${database}reader`
const password = crypto.randomUUID()
let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'chkit-broken-views-'))
  await db.command(`CREATE DATABASE ${database}`)
})
afterAll(async () => {
  await db.command(`DROP USER IF EXISTS ${user}`)
  await dropDatabase(db, database)
  await db.close()
  await rm(dir, { recursive: true, force: true })
})

async function writeConfig(name: string, check: object, credentials = { username: LOCAL_STACK_ENV.clickhouseUser, password: LOCAL_STACK_ENV.clickhousePassword }) {
  await writeFile(join(dir, `${name}.config.ts`), `export default ${JSON.stringify({
    schema: join(dir, 'schema.ts'),
    outDir: join(dir, 'chkit'),
    check,
    clickhouse: { url: LOCAL_STACK_ENV.clickhouseUrl, database, ...credentials },
  })}`)
}

function run(args: string[], { exitCode = 0, config = 'on' } = {}): string {
  const result = runCli(dir, [...args, '--config', join(dir, `${config}.config.ts`)], { CI: '1' })
  expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(exitCode)
  return result.stdout
}
const json = (args: string[], options?: { exitCode?: number; config?: string }) => JSON.parse(run([...args, '--json'], options))

const writeSchema = (columns: string) => writeFile(join(dir, 'schema.ts'), `
import { materializedView, schema, table, view } from ${JSON.stringify(CORE_ENTRY)}
const database = '${database}'
const v = (name, as) => view({ database, name, as })
const mv = (name, as, extra) => materializedView({ database, name, to: { database, name: 'target' }, as, ...extra })
const t = (name, columns) => table({ database, name, engine: 'MergeTree()', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }, ...columns] })
export default schema(
  t('events', [${columns}]),
  t('source', []),
  t('target', [{ name: 'label', type: 'String' }]),
  v('ids', 'SELECT id FROM ${database}.events'),
  v('huge_scalar', 'SELECT id, (SELECT max(number) FROM numbers(1000000000000)) AS n FROM ${database}.events'),
  v('days', 'SELECT id, day FROM ${database}.events'),
  v('days_chain', 'SELECT id FROM ${database}.days'),
  v('days_in', "SELECT id FROM ${database}.source WHERE id IN (SELECT id FROM ${database}.events WHERE day > '2020-01-01')"),
  v('totals', 'SELECT sum(amount) AS total FROM ${database}.events'),
  v('by_id', 'SELECT id FROM ${database}.events WHERE id = {id:UInt64}'),
  mv('labels', "SELECT id, 'x' AS label FROM ${database}.source"),
  mv('labels_join', 'SELECT s.id AS id, toString(e.day) AS label FROM ${database}.source AS s INNER JOIN ${database}.events AS e ON s.id = e.id'),
  mv('labels_refresh', "SELECT id, 'x' AS label FROM ${database}.ids", { refresh: { every: '1 YEAR', append: true } }),
)`)

const parameterized = { view: `${database}.by_id`, reason: 'parameterized' }

test('names exactly the views a migration broke, while drift stays clean', async () => {
  await writeConfig('on', { failOnBrokenViews: true })
  await writeConfig('off', {})
  await writeSchema("{ name: 'day', type: 'Date' }, { name: 'amount', type: 'UInt64' }")
  run(['generate'])
  run(['migrate', '--apply'])
  await db.command(`INSERT INTO ${database}.events SELECT number, today(), 1 FROM numbers(10)`)
  const rows = () => db.query(`SELECT count() AS n FROM ${database}.target`)
  const before = await rows()

  expect(json(['check'])).toMatchObject({
    ok: true, failedChecks: [], policy: { failOnBrokenViews: true }, views: { checked: 9, broken: [], notChecked: [parameterized] },
  })

  await writeSchema("{ name: 'amount', type: 'String' }")
  run(['generate'])
  run(['migrate', '--apply', '--allow-destructive'])

  const broken = ['days', 'days_chain', 'days_in', 'labels_join', 'totals'].map((name) => ({
    view: `${database}.${name}`,
    error: expect.stringContaining(name === 'totals' ? 'String' : 'day'),
  }))
  const views = { checked: 9, broken, notChecked: [parameterized] }
  expect(json(['check'], { exitCode: 1 })).toMatchObject({ ok: false, failedChecks: ['broken_views'], drifted: false, pendingCount: 0, views })
  const text = run(['check'], { exitCode: 1 })
  expect(text).toContain('Broken views: 5 (9 checked)\n')
  expect(text).toContain(`Views not checked: 1\n- ${database}.by_id: parameterized\n`)

  for (const args of [['check'], ['check', '--strict']]) {
    const payload = json(args, { config: 'off' })
    expect(payload).toMatchObject({ ok: true, policy: { failOnBrokenViews: false } })
    expect(payload).not.toHaveProperty('views')
  }

  await writeFile(join(dir, 'chkit/migrations/29990101000000_pending.sql'), 'SELECT 1;\n')
  await db.command(`ALTER TABLE ${database}.source ADD COLUMN extra UInt8`)
  expect(json(['check', '--only-views'], { exitCode: 1, config: 'off' })).toEqual({
    command: 'check', schemaVersion: 1, ok: false, failedChecks: ['broken_views'], views,
  })
  expect(await rows()).toEqual(before)
}, 180_000)

test('--only-views passes despite pending migrations and drift, and lists what the user may not read', async () => {
  await db.command(`ALTER TABLE ${database}.events ADD COLUMN day Date, MODIFY COLUMN amount UInt64`)
  expect(json(['check', '--only-views'])).toMatchObject({ ok: true, views: { checked: 9, broken: [] } })
  expect(json(['check'], { exitCode: 1 }).failedChecks).toEqual(['pending_migrations', 'schema_drift'])

  await db.command(`CREATE USER ${user} IDENTIFIED BY '${password}'`)
  await db.command(`GRANT SELECT ON ${database}.ids TO ${user}`)
  await db.command(`GRANT SELECT ON ${database}.events TO ${user}`)
  await writeConfig('reader', {}, { username: user, password })
  const { ok, views } = json(['check', '--only-views'], { config: 'reader' })
  expect(ok).toBe(true)
  expect(views).toMatchObject({ checked: 1, broken: [] })
  expect(views.notChecked).toHaveLength(9)
  expect(views.notChecked).toContainEqual({ view: `${database}.days`, reason: 'access_denied', error: expect.stringContaining('SELECT') })

  await db.command(`ALTER TABLE ${database}.target RENAME COLUMN label TO text`)
  const target = json(['check', '--only-views'], { exitCode: 1 }).views.broken
  expect(target.map(({ view }: { view: string }) => view)).toEqual(['labels', 'labels_join', 'labels_refresh'].map((name) => `${database}.${name}`))
  expect(target[0].error).toBe(`Its target ${database}.target has no column "label", so ClickHouse drops the values.`)
}, 180_000)
