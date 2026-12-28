import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { createFixture } from './drift-fixture.js'
import {
  createJournalTableName, createLiveExecutor, createPrefix, getLiveEnv, quoteIdent, waitForRows, waitForTable,
} from './e2e-testkit.js'
import { builtCli, core } from './built-cli-fixture.js'

async function columnFixture() {
  const env = getLiveEnv()
  const executor = createLiveExecutor(env)
  const database = env.clickhouseDatabase
  const name = `${createPrefix('column_ttl')}events`
  const journal = createJournalTableName('column_ttl')
  const target = `${quoteIdent(database)}.${quoteIdent(name)}`
  const { dir, configPath, schemaPath } = await createFixture({ database, usersTableName: name })
  const { run, ok: cli } = builtCli(dir, configPath, journal)
  let step = 0
  const writeSchema = (column: string, extra = '') => writeFile(schemaPath, `
    import { schema, sql, table } from '${core}'
    export default schema(table({
      database: '${database}', name: '${name}', engine: 'MergeTree', orderBy: ['id'],
      columns: [{ name: 'id', type: 'UInt64' }, { name: 'ts', type: 'DateTime' }, ${column}, ${extra}],
    }))
  `)
  const migrate = async (column: string, extra?: string, ...flags: string[]) => {
    await writeSchema(column, extra)
    cli('generate', '--migration-id', `209901010000${String(++step).padStart(2, '0')}`)
    cli('migrate', '--execute', ...flags)
  }
  const drift = () => cli('drift', '--table', `${database}.${name}`).tableDrift
  const clean = () => {
    expect(drift()).toEqual([])
    expect(cli('generate').operationCount).toBe(0)
  }
  const stored = (definition: string) => waitForRows<{ query: string }>(executor,
    `SELECT create_table_query AS query FROM system.tables WHERE database = '${database}' AND name = '${name}'`,
    (rows) => rows[0]?.query.includes(definition) === true, definition)
  const values = () => executor.query<{ id: string; s: string }>(`SELECT toString(id) AS id, s FROM ${target} ORDER BY id`)
  const insert = () => executor.command(`INSERT INTO ${target} (id, ts, s) SELECT 1, now() - INTERVAL 36 HOUR, 'old' UNION ALL SELECT 2, now(), 'new'`)
  const close = async () => {
    await executor.command(`DROP TABLE IF EXISTS ${target}`)
    await executor.command(`DROP TABLE IF EXISTS ${quoteIdent(database)}.${quoteIdent(journal)}`)
    await executor.close()
    await rm(dir, { recursive: true, force: true })
  }
  return { database, name, dir, executor, target, run, cli, writeSchema, migrate, drift, clean, stored, values, insert, close }
}

const s = (ttl: string, type = 'String') => `{ name: 's', type: '${type}', default: 'gone', comment: 'c', codec: { kind: 'ZSTD', level: 3 }, ${ttl} }`
const day = "ttl: 'ts + INTERVAL 1 DAY'"
const definition = (type: string, ttl: string) => `\`s\` ${type} DEFAULT 'gone' COMMENT 'c' CODEC(ZSTD(3))${ttl}`

test('an expired value resets to its default, the row and unexpired values stay, and every change drifts clean', async () => {
  const { database, name, executor, target, migrate, clean, stored, values, insert, close } = await columnFixture()
  const kept = [{ id: '1', s: 'old' }, { id: '2', s: 'new' }]
  const reset = [{ id: '1', s: 'gone' }, { id: '2', s: 'new' }]
  try {
    await migrate(s(day))
    await waitForTable(executor, database, name)
    clean()
    await insert()
    await executor.command(`OPTIMIZE TABLE ${target} FINAL`)
    expect(await values()).toEqual(reset)

    await migrate(s('ttl: sql`ts + toIntervalDay(3)`'))
    await stored(definition('String', ' TTL ts + toIntervalDay(3)'))
    clean()
    await executor.command(`TRUNCATE TABLE ${target}`)
    await insert()
    await executor.command(`OPTIMIZE TABLE ${target} FINAL`)
    expect(await values()).toEqual(kept)

    await migrate(s("ttl: 'ts + INTERVAL 3 DAY'", 'LowCardinality(String)'))
    await stored(definition('LowCardinality(String)', ' TTL ts + toIntervalDay(3)'))
    clean()

    await migrate(s(''))
    await stored(definition('String', ')'))
    clean()

    await migrate(s(day), "{ name: 'n', type: 'String', ttl: \"ts + toIntervalDay(if(s = 'a  b', 1, 2))\" }")
    await stored(definition('String', ' TTL ts + toIntervalDay(1), `n` String TTL ts + toIntervalDay(if(s = \'a  b\', 1, 2))'))
    clean()
    await waitForRows(executor, `SELECT toString(id) AS id, s FROM ${target} ORDER BY id`,
      (rows) => JSON.stringify(rows) === JSON.stringify(reset), 'the ALTER expired the value')

    const until = (type: string, ttl: string) => migrate(s(day), `{ name: 'n', type: 'String', ttl: '${ttl}' }, { name: 'until', type: '${type}' }`)
    await until('UInt32', 'toDateTime(until)')
    await until('DateTime', 'until')
    clean()

    const renamed = (rest: string) => s(rest).replace("name: 's'", "name: 'v', renamedFrom: 's'")
    await migrate(renamed(day), "{ name: 'n', type: 'String', ttl: \"ts + toIntervalDay(if(v = 'a  b', 1, 2))\" }, { name: 'until', type: 'DateTime' }")
    await stored(definition('String', ' TTL ts + toIntervalDay(1)').replace('`s`', '`v`'))
    clean()
    expect(await executor.query(`SELECT v FROM ${target} ORDER BY id`)).toEqual([{ v: 'gone' }, { v: 'new' }])

    const reader = (column: string, ttl: string) => migrate(
      s(day).replace("name: 's'", "name: 'v'"), `{ name: 'n', type: 'String', ttl: '${ttl}' }, ${column}`)
    await reader("{ name: 'expiry', renamedFrom: 'until', type: 'DateTime', comment: 'r' }", 'expiry')
    clean()
    await reader("{ name: 'expiry', type: 'DateTime', comment: 'r', ttl: 'expiry' }", 'expiry')
    clean()
    await reader("{ name: 'expires', renamedFrom: 'expiry', type: 'DateTime', comment: 'r', ttl: 'expires + INTERVAL 1 DAY' }", 'expires')
    clean()
  } finally {
    await close()
  }
}, 180_000)

test('a TTL added by hand is drift, is never removed, and pull adopts it', async () => {
  const { database, name, dir, executor, target, run, cli, writeSchema, migrate, drift, clean, stored, close } = await columnFixture()
  const mismatch = [{ changedColumns: ['s'], reasonCodes: ['changed_column'], ttlMismatch: false }]
  try {
    await migrate(s(''))
    await waitForTable(executor, database, name)
    await executor.command(`ALTER TABLE ${target} MODIFY COLUMN s String TTL ts + INTERVAL 1 DAY`)
    await stored(definition('String', ' TTL ts + toIntervalDay(1)'))
    expect(drift()).toMatchObject(mismatch)
    expect(run('check', '--table', `${database}.${name}`).exitCode).toBe(1)
    expect(cli('generate').operationCount).toBe(0)

    await migrate(s('', 'LowCardinality(String)'))
    await stored(definition('LowCardinality(String)', ' TTL ts + toIntervalDay(1)'))
    expect(drift()).toMatchObject(mismatch)

    const pulled = join(dir, 'pulled.ts')
    cli('pull', '--database', database, '--out-file', pulled)
    const declared = (await readFile(pulled, 'utf8')).match(/name: "s", .*? (ttl: "[^"]*")/)?.[1] ?? ''
    expect(declared).toBe('ttl: "ts + toIntervalDay(1)"')
    await migrate(s(declared, 'LowCardinality(String)'))
    clean()

    await writeSchema(s(`${day.slice(0, -1)} DELETE'`))
    const invalid = run('generate')
    expect(invalid.exitCode).toBe(1)
    expect(invalid.stdout + invalid.stderr).toContain('must be one expiry expression')
  } finally {
    await close()
  }
}, 180_000)

test('columns that read each other through a TTL are added and dropped', async () => {
  const { database, name, executor, migrate, clean, stored, close } = await columnFixture()
  const plain = "{ name: 's', type: 'String' }"
  const pair = `{ name: 'body', type: 'String', ttl: 'expires' },
    { name: 'expires', type: 'DateTime', defaultKind: 'MATERIALIZED', default: { expression: "toDateTime(JSONExtractUInt(body, 'exp'))" } },
    { name: 'a', type: 'DateTime', ttl: 'b' }, { name: 'b', type: 'DateTime', ttl: 'a' }`
  try {
    await migrate(plain)
    await waitForTable(executor, database, name)
    await migrate(plain, pair)
    await stored('`body` String TTL expires')
    clean()
    await migrate(plain, '', '--allow-destructive')
    clean()
  } finally {
    await close()
  }
}, 180_000)
