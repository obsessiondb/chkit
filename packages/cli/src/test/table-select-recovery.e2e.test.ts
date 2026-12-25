import { expect, test } from 'bun:test'
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { dropDatabase, waitForColumn, waitForTable } from './e2e-testkit.js'
import { core } from './node-cli-fixture.js'
import { withSelect } from './table-select-fixture.js'

test('scoped inference follows both sides of a rename before pinning a query', withSelect(async ({ database, executor, connection, config, schema: path, run, ok }) => {
  const destination = `${database}_moved`
  const configure = (live: boolean) => writeFile(config, `
    export default { schema: './schema.ts', clickhouse: ${live ? JSON.stringify(connection) : 'undefined'} }
  `)
  const initial = 'SELECT toUInt64(7) AS id'
  const tables = ['dsl', 'cli', 'explicit'].map((name) => ({
    name: `old_${name}`, database, engine: 'MergeTree', orderBy: ['id'], as: initial,
    columns: name === 'explicit' ? [{ name: 'id', type: 'UInt64' }] : 'infer',
  }))
  const schema = (definitions: object[]) => writeFile(path, `
    import { table } from '${core}'
    export const definitions = ${JSON.stringify(definitions)}.map(def => table(def))
  `)
  try {
    await configure(true)
    await schema(tables)
    ok('generate')
    for (const [i, prior] of tables.entries()) {
      const name = `new_${i}`
      const db = i === 1 ? destination : database
      const from = `${database}.${prior.name}`
      const to = `${db}.${name}`
      const mapping = i === 1 ? ['--rename-table', `${from}=${to}`] : []
      const selector = i === 0 ? prior.name : i === 1 ? `${database}.old_cl*` : from
      const renamed = { ...prior, database: db, name, columns: 'infer',
        renamedFrom: i === 1 ? undefined : { database, name: prior.name } }
      const replace = (def: object) => schema(tables.map((item) => item === prior ? def : item))
      await configure(false)
      if (i < 2) {
        await replace(renamed)
        const stable = ok('generate', '--dryrun', '--table', selector, ...mapping)
        expect(stable.operations.some((op: { type: string }) => op.type === 'alter_table_rename_table')).toBe(true)
      }
      const changed = { ...renamed, as: 'SELECT toUInt64(9) AS id, toUInt8(1) AS v' }
      await replace(changed)
      for (const selected of [selector, to]) {
        const offline = run('generate', '--dryrun', '--table', selected, ...mapping)
        expect(offline.exitCode).toBe(1)
        expect(offline.stdout + offline.stderr).toContain('requires a ClickHouse connection')
      }
      const unrelated = i === 0 ? 'old_cli' : 'new_0'
      expect(ok('generate', '--dryrun', '--table', unrelated, ...mapping).operations).toEqual([])
      await configure(true)
      const plan = ok('generate', '--dryrun', '--table', selector, ...mapping)
      const operations = plan.operations.map((op: { type: string }) => op.type)
      expect(operations).toContain('alter_table_rename_table')
      expect(operations).toContain('alter_table_add_column')
      expect(operations).not.toContain('drop_table')
      expect(plan.warnings.join()).toContain('initial SELECT changed')
      ok('generate', '--table', selector, ...mapping)
      tables[i] = changed
      await configure(false)
      expect(ok('generate', '--dryrun')).toMatchObject({ operationCount: 0, warnings: [] })
    }
    await configure(true)
    ok('migrate', '--apply')
    for (const { database: db, name } of tables) await waitForColumn(executor, db, name, 'v')
    const queries = tables.map(({ database: db, name }) =>
      `SELECT '${name}' AS source, toUInt32(id) AS id, v FROM ${db}.${name}`
    )
    const rows = await executor.query<{ source: string; id: number; v: number }>(queries.join(' UNION ALL '))
    for (const { name } of tables) {
      expect(rows.filter(row => row.source === name)).toEqual([{ source: name, id: 7, v: 0 }])
    }
  } finally {
    await dropDatabase(executor, destination)
  }
}), 120_000)

test('a regenerated load must find an absent destination even under a new filename', withSelect(
  async ({ database, executor, connection, config, schema, run, ok }) => {
    const initial = `
      import { database, table } from '${core}'
      export const db = database({ name: '${database}' })
      const fields = { database: '${database}', engine: 'MergeTree', orderBy: ['id'] }
      const columns = [{ name: 'id', type: 'UInt64' }]
      const daily = table({ ...fields, name: 'daily', columns: 'infer', as: 'SELECT number AS id FROM numbers(3)' })
      export const inferred = table({ ...daily, name: 'inferred' })
      export const explicit = table({ ...daily, name: 'explicit', columns })
    `
    const target = `${database}.copy`
    const ids = (name: string) => executor.query(`SELECT toUInt32(id) AS value FROM ${database}.${name} ORDER BY id`)
    const rows = [{ value: 0 }, { value: 1 }, { value: 2 }]
    await writeFile(config, `export default { schema: './schema.ts', clickhouse: ${JSON.stringify(connection)} }`)
    await writeFile(schema, initial)
    const { snapshotFile } = ok('generate')
    const snapshot = await readFile(snapshotFile)
    await appendFile(schema, `export const copy = table({ ...fields, name: 'copy', columns, as: 'SELECT id FROM ${database}.missing' })`)
    const failed = ok('generate', '--name', 'original')
    const result = run('migrate', '--apply')
    expect(result.exitCode).toBe(1)
    expect(result.stdout + result.stderr).toContain('missing')
    expect(await ids('explicit')).toEqual(rows)
    expect(await ids('inferred')).toEqual(rows)
    await executor.command(`CREATE TABLE IF NOT EXISTS ${target} (id UInt64) ENGINE = MergeTree ORDER BY id`)
    await waitForTable(executor, database, 'copy')
    await executor.command(`INSERT INTO ${target} VALUES (99)`)
    ok('migrate', '--abandon', basename(failed.migrationFile), '--apply')
    await rm(failed.migrationFile)
    await writeFile(snapshotFile, snapshot)
    await writeFile(schema, `${initial}export const copy = table({ ...daily, name: 'copy', columns })`)
    const fixed = ok('generate', '--name', 'repaired')
    expect(fixed.migrationFile).not.toBe(failed.migrationFile)
    const blocked = run('migrate', '--apply')
    expect(blocked.exitCode).toBe(1)
    expect(blocked.stdout + blocked.stderr).toContain('preserve the table')
    expect(await ids('copy')).toEqual([{ value: 99 }])
    await executor.command(`RENAME TABLE ${target} TO ${database}.preserved`)
    await waitForTable(executor, database, 'preserved')
    ok('migrate', '--apply')
    ok('migrate', '--apply')
    expect(await ids('copy')).toEqual(rows)
    expect(await ids('preserved')).toEqual([{ value: 99 }])
  }
), 120_000)
