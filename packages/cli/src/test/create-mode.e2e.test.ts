import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { expect, test } from 'bun:test'
import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'
import { assertViewReplacementSafe } from '@chkit/core'

import { createJournalTableName, createLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic } from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'

test('Node migrations replace a view, preserve dependents and guard each retry on stock ClickHouse', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chkit-create-mode-'))
  const database = createPrefix('create_mode')
  const journal = createJournalTableName('create_mode')
  const env = LOCAL_STACK_ENV
  const db = createLiveExecutor(env)
  const target = `${database}.recent`
  const source = `${database}.events`
  const cli = (args: string[], exit = 0) => {
    const result = spawnWithTimeout(['node', join(import.meta.dir, '../../dist/bin/chkit.js'), ...args, '--json'], {
      cwd: dir, env: { CHKIT_JOURNAL_TABLE: journal },
    })
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(exit)
    return JSON.parse(result.stdout)
  }
  const schema = (as: string, mode = 'orReplace') => writeFile(join(dir, 'schema.ts'), `
    import { database as declareDatabase, table, view } from '${join(import.meta.dir, '../../../core/dist/index.js')}'
    const database = declareDatabase({ name: '${database}' })
    const load = { database, engine: 'MergeTree', orderBy: ['id'], createMode: 'strict',
      as: 'SELECT toUInt32(number) AS id FROM numbers(2)' }
    export const explicit = table({ ...load, name: 'explicit_load', columns: [{ name: 'id', type: 'UInt32' }] })
    export const inferred = table({ ...load, name: 'inferred_load', columns: 'infer' })
    export const events = table({ database, name: 'events', columns: [{ name: 'id', type: 'UInt32' }],
      engine: 'MergeTree', orderBy: ['id'], createMode: 'strict' })
    export const recent = view({ database, name: 'recent', createMode: '${mode}', as: '${as}' })
    export const dependent = view({ database, name: 'dependent', as: 'SELECT id FROM ${target}' })
  `)
  const read = (name: string) => db.query(`SELECT id FROM ${name} ORDER BY id`)
  const apply = ['migrate', '--apply']
  try {
    await db.command(`CREATE DATABASE ${database}`)
    await writeFile(join(dir, 'clickhouse.config.ts'), `export default {
      schema: ['./schema.ts'], clickhouse: { url: '${env.clickhouseUrl}', password: '${env.clickhousePassword}', database: '${database}' }
    }`)
    const select = `SELECT id FROM ${source}`
    await schema(select)
    const initial = cli(['generate'])
    expect(initial.warnings.join(' ')).toContain('overwrites')
    const sql = await readFile(initial.migrationFile, 'utf8')
    for (const name of ['explicit_load', 'inferred_load']) expect(sql).toContain(`CREATE TABLE ${database}.${name}`)
    expect(cli(['snapshot', 'rebuild', '--dryrun']).previous.changed).toEqual([])
    expect(cli(['snapshot', 'rebuild']).written).toBe(false)
    expect(cli(['migrate']).schemaWarnings[0].operation).toBe('CREATE OR REPLACE VIEW')
    cli(apply)
    for (const name of ['explicit_load', 'inferred_load']) {
      expect(await read(`${database}.${name}`)).toEqual([{ id: 0 }, { id: 1 }])
    }
    await db.command(`INSERT INTO ${source} VALUES (1), (20)`)
    const dependent = `${database}.dependent`
    expect(await read(dependent)).toEqual([{ id: 1 }, { id: 20 }])
    await schema(select, 'strict')
    expect(cli(['generate']).operationCount).toBe(0)
    await schema(`${select} WHERE id > 10`)
    expect(cli(['generate']).operationCount).toBe(1)
    cli(apply)
    expect(await read(dependent)).toEqual([{ id: 20 }])
    expect(cli(['generate']).operationCount).toBe(0)
    expect(cli(['drift']).objectDrift).toEqual([])
    await db.command(`CREATE OR REPLACE VIEW ${target} AS ${select}`)
    expect(cli(['drift']).objectDrift).toContainEqual(expect.objectContaining({ object: target, code: 'query_mismatch' }))
    await schema(`SELECT missing FROM ${source}`)
    const { migrationFile } = cli(['generate'])
    expect(cli(apply, 1).error.message).toContain('missing')
    expect(await read(dependent)).toEqual([{ id: 1 }, { id: 20 }])

    await db.command(`DROP VIEW ${dependent} SYNC`)
    await db.command(`DROP VIEW ${target} SYNC`)
    await db.command(`CREATE TABLE ${target} (id UInt32) ENGINE = MergeTree ORDER BY id`)
    await db.command(`INSERT INTO ${target} VALUES (42)`)
    const repaired = (await readFile(migrationFile, 'utf8')).replace('SELECT missing', 'SELECT id')
    await writeFile(migrationFile, repaired)
    expect(cli([...apply, '--retry', basename(migrationFile)], 1).error.message).toContain('MergeTree')
    expect(await read(target)).toEqual([{ id: 42 }])
    await db.command(`DROP TABLE ${target} SYNC`)
    await db.command(`CREATE MATERIALIZED VIEW ${target} ENGINE = MergeTree ORDER BY id AS ${select}`)
    await db.command(`INSERT INTO ${source} VALUES (99)`)
    expect(cli(apply, 1).error.message).toContain('MaterializedView')
    expect(await read(target)).toEqual([{ id: 99 }])

    await dropDatabase(db, database)
    await db.command(`CREATE DATABASE ${database}`)
    await db.command(`CREATE TABLE ${source} (id UInt32) ENGINE = Memory`)
    expect(cli(apply, 1).error.message).toContain('already exists')
    await db.command(`DROP TABLE ${source} SYNC`)
    cli(apply)
    await db.command(`INSERT INTO ${source} VALUES (3)`)
    expect(await read(dependent)).toEqual([{ id: 3 }])
  } finally {
    await dropDatabase(db, database)
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 240_000)

test('an empty system.tables result under restricted visibility cannot authorize replacement', async () => {
  const user = createPrefix('hidden')
  const db = createLiveExecutor(LOCAL_STACK_ENV)
  const restricted = createLiveExecutor({ ...LOCAL_STACK_ENV, clickhouseUser: user, clickhousePassword: '' })
  try {
    await db.command(`CREATE USER ${user}`)
    await db.command(`CREATE TABLE default.${user} (id UInt32) ENGINE = Memory`)
    expect(await restricted.query(`SELECT engine FROM system.tables WHERE database = 'default' AND name = '${user}'`)).toEqual([])
    await expect(assertViewReplacementSafe(restricted, `CREATE OR REPLACE VIEW default.${user} AS SELECT 1`)).rejects.toThrow('SHOW TABLES')
  } finally {
    await db.command(`DROP TABLE IF EXISTS default.${user} SYNC`)
    await db.command(`DROP USER IF EXISTS ${user}`)
    await restricted.close()
    await db.close()
  }
}, 60_000)
