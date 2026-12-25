import { expect, test } from 'bun:test'
import { appendFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createJournalTableName, dropDatabase, formatTestDiagnostic, waitForTable } from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'
import { cli, core, nodeCli, root } from './node-cli-fixture.js'
import { withSelect } from './table-select-fixture.js'

test('initial SELECT is ordered, pinned and replayed only from the original migration', withSelect(
  async ({ cwd, config, schema, database, executor, configure, write, rows, original, edited, journal }) => {
    const { run, ok } = nodeCli(cwd, config, journal)
    await configure(false)
    await write(true, original)
    const codegen = run('codegen')
    expect(codegen.exitCode).toBe(1)
    expect(codegen.stdout + codegen.stderr).toContain('Run chkit generate to infer columns')
    const offline = run('generate')
    expect(offline.exitCode).toBe(1)
    expect(offline.stdout + offline.stderr).toContain('requires a ClickHouse connection')
    await configure(true)
    await executor.command(`CREATE DATABASE ${database}`)
    const missing = run('generate')
    expect(missing.exitCode).toBe(1)
    expect(missing.stdout + missing.stderr).toContain('z_source')
    await configure(false)
    await write(false, original)
    const preview = ok('generate', '--dryrun')
    expect(preview.operations.slice(-2).map((op: { key: string }) => op.key)).toEqual([
      `table:${database}.z_source`, `table:${database}.a_copy`,
    ])
    expect(preview.operations.at(-1).sql).toContain(original)
    const { migrationFile, snapshotFile } = ok('generate')
    const history = await readFile(migrationFile, 'utf8')
    const checkScope = async () => {
      await configure(false)
      await write(true, `SELECT id FROM ${database}.missing`)
      await appendFile(schema, `
        export const future = table({ ...fields, name: 'future', columns: 'infer', as: 'SELECT id FROM ${database}.missing' })
      `)
      ok('generate', '--table', 'z_source')
      await configure(true)
      expect(ok('check', '--table', 'z_source').drifted).toBe(false)
      const selected = run('check', '--table', 'a_copy')
      expect(selected.exitCode).toBe(1)
      expect(selected.stdout).toContain('codegen_unresolved_columns')
      expect(run('codegen', '--check').exitCode).toBe(1)
      expect(await readFile(join(cwd, 'types.ts'), 'utf8')).toContain('ACopy')
      expect(await readFile(join(cwd, 'types.ts'), 'utf8')).not.toContain('Future')
    }
    await configure(true)
    ok('migrate', '--apply')
    await waitForTable(executor, database, 'a_copy')
    expect(await rows()).toEqual([{ value: 0 }, { value: 1 }])
    expect(ok('drift').drifted).toBe(false)
    await checkScope()
    const before = await readFile(snapshotFile, 'utf8')
    await write(true, edited)
    expect(ok('generate', '--dryrun').warnings.join()).toContain('initial SELECT changed')
    expect(await readFile(snapshotFile, 'utf8')).toBe(before)
    const change = ok('generate')
    expect(change.migrationFile).toBeNull()
    expect(change.warnings.join()).toContain('initial SELECT changed')
    const pinned = JSON.parse(await readFile(snapshotFile, 'utf8')).definitions[0]
    expect(pinned.as).toBe(edited)
    expect(pinned.columns).toMatchObject([{ name: 'id', type: 'UInt64' }])
    expect(pinned.inferredColumns).toEqual([{ name: 'id', type: 'UInt64' }])
    await checkScope()
    await write(true, edited)
    await configure(false)
    expect(ok('generate')).toMatchObject({ operationCount: 0, warnings: [] })
    expect(ok('snapshot', 'rebuild').written).toBe(false)
    const formatted = edited.replace(' FROM ', ' /* same source */ \n FROM ')
    await write(true, formatted)
    expect(ok('generate', '--dryrun')).toMatchObject({ operationCount: 0, warnings: [] })
    await write(true, formatted, 'renamed', 'a_copy')
    expect(ok('generate', '--dryrun').operations[0].type).toBe('alter_table_rename_table')
    ok('generate', '--table', 'z_source')
    expect(await readFile(join(cwd, 'types.ts'), 'utf8')).toContain('Renamed')
    ok('codegen', '--check')
    await write(true, formatted, 'renamed')
    expect(ok('generate', '--dryrun', '--rename-table', `${database}.a_copy=${database}.renamed`).operations[0].type).toBe('alter_table_rename_table')
    await write(false, `SELECT id FROM ${database}.a_copy`, 'replacement')
    expect(run('generate', '--dryrun').stdout).toContain('separate migrations')
    expect(ok('generate', '--dryrun', '--table', 'replacement').operations.at(-1).type).toBe('create_table')
    await configure(true, 'cluster')
    expect(ok('generate', '--dryrun', '--table', 'z_source').operations).toMatchObject([{ type: 'create_database' }])
    expect(run('generate', '--dryrun', '--table', 'replacement').stdout).toContain('ON CLUSTER')
    await configure(true)
    const saved = await readFile(snapshotFile, 'utf8')
    await write(true, `SELECT id FROM ${database}.missing`)
    const check = run('check')
    expect(check.stdout).toContain('codegen_unresolved_columns')
    expect(JSON.parse(check.stdout).drifted).toBe(false)
    expect(run('generate').exitCode).toBe(1)
    expect(await readFile(snapshotFile, 'utf8')).toBe(saved)
    await write(true, edited)
    expect(await readFile(migrationFile, 'utf8')).toBe(history)
    ok('migrate', '--apply')
    expect(await rows()).toEqual([{ value: 0 }, { value: 1 }])
    await dropDatabase(executor, database)
    const replay = nodeCli(cwd, config, createJournalTableName('replay'))
    replay.ok('migrate', '--apply')
    await waitForTable(executor, database, 'a_copy')
    expect(await rows()).toEqual([{ value: 0 }, { value: 1 }])
    expect(replay.ok('drift').drifted).toBe(false)
    await write(true, `SELECT id, toUInt8(1) AS extra FROM ${database}.z_source`)
    expect(replay.ok('generate', '--dryrun').operations[0].sql).toContain('ADD COLUMN')
    await write(true, `SELECT * FROM ${database}.z_source`, 'wider')
    const wider = await readFile(schema, 'utf8')
    await writeFile(schema, wider.replace("name: 'z_source', columns,", "name: 'z_source', columns: [...columns, { name: 'amount', type: 'UInt64' }],"))
    expect(replay.run('generate', '--dryrun').stdout).toContain('separate migrations')
  }
), 180_000)

test('initial SELECT keeps settings operands', withSelect(
  async ({ schema, header, configure, executor, database, ids, ok }) => {
    await configure(true)
    await writeFile(schema, header)
    const expressions = [
      ['bare', 'SELECT toUInt64(7) AS id SETTINGS use_query_cache, enable_reads_from_query_cache', [7]],
      ['negated', 'WITH 1 AS settings SELECT NOT settings id', [0]],
      ['negated_alias', 'SELECT NOT settings id, n=1 AS yes FROM (SELECT 0 AS settings,1 AS n)', [1]],
      ['negated_union', 'SELECT 1 AS id UNION ALL WITH 1 AS settings SELECT NOT settings id', [0, 1]],
      ['membership', 'WITH (1,2) AS settings SELECT 2 GLOBAL IN settings id', [1]],
      ['pattern', "WITH 'abc' AS settings SELECT 'abc' LIKE settings id", [1]],
      ['comparison', "WITH 'a' AS settings SELECT 'a' NOT ILIKE settings id", [0]],
      ['division', 'WITH 2 AS settings SELECT 7 DIV settings id, n = 1 AS same FROM (SELECT 1 AS n)', [3]],
      ['negated_order', 'WITH 1 AS settings SELECT 1 AS id ORDER BY NOT settings DESC, id = 1', [1]],
      ['negated_second', 'WITH 1 AS settings SELECT 1 AS id ORDER BY id, NOT settings DESC, id = 1', [1]],
      ['case_else', 'SELECT number AS id FROM (SELECT number, number % 2 AS settings FROM numbers(64)) WHERE CASE WHEN number % 2 = 0 THEN 1 ELSE settings END', Array.from({ length: 64 }, (_, i) => i)],
      ['trailing_comma', 'WITH settings AS (SELECT 1 AS id, 2 AS value) SELECT id, value, FROM settings s', [1]],
      ['negated_clause', 'WITH 1 AS settings SELECT NOT settings id SETTINGS use_query_cache, max_threads = 1', [0]],
      ['product', 'SELECT a * settings id, n = 1 AS same FROM (SELECT 3 AS a, 5 AS settings, 1 AS n)', [15]],
      ['arithmetic', 'SELECT a + settings id, n = 1 AS same FROM (SELECT 2 AS a, 5 AS settings, 1 AS n)', [7]],
      ['all_columns', 'SELECT ALL settings id, n = 1 AS same FROM (SELECT 7 AS settings, 1 AS n)', [7]],
      ['equality', 'SELECT settings id, n = 1 AS same FROM (SELECT toUInt64(7) AS settings, toUInt8(1) AS n)', [7]],
    ] as const
    for (const [name, query] of expressions) {
      await appendFile(schema, `
        export const expr_${name} = table({ ...fields, name: 'expr_${name}', columns: 'infer', as: ${JSON.stringify(query)} })
      `)
    }
    ok('generate', '--table', 'expr_*')
    ok('migrate', '--apply')
    for (const [name, , expected] of expressions) {
      await waitForTable(executor, database, `expr_${name}`)
      expect(await ids(`${database}.expr_${name}`), name).toEqual(expected.map((value) => ({ value })))
    }
  }
), 180_000)

test('initial SELECT keeps set branches and partition limits', withSelect(
  async ({ schema, header, configure, executor, database, ids, ok }) => {
    await configure(true)
    await writeFile(schema, header)
    const expressions = [
      ['sorted', 'SELECT id FROM (SELECT number AS id, number % 2 AS settings FROM numbers(5)) ORDER BY settings DESC, id = 1', [0, 1, 2, 3, 4]],
      ['widened', 'SELECT toUInt8(1) AS id SETTINGS max_threads = 1 UNION ALL SELECT toUInt16(2) AS id', [1, 2]],
      ['grouped', 'SELECT number AS id FROM numbers(3) UNION ALL SELECT number AS id FROM numbers(10, 3) SETTINGS max_threads = 1 INTERSECT SELECT number AS id FROM numbers(11, 1)', [0, 1, 2, 11]],
      ['remaining', 'SELECT number AS id FROM numbers(3) SETTINGS max_threads = 1 EXCEPT SELECT toUInt64(1) AS id', [0, 2]],
    ] as const
    for (const [name, query] of expressions) {
      await appendFile(schema, `
        export const expr_${name} = table({ ...fields, name: 'expr_${name}', columns: 'infer', as: ${JSON.stringify(query)} })
      `)
    }
    const partitioned = {
      div: 'SELECT number AS id FROM numbers(128) AS div',
      like: 'SELECT number AS id, number AS like FROM numbers(128) ORDER BY like',
      grouped: 'SELECT number AS id, number AS from FROM numbers(128) GROUP BY id, from',
      ordered: 'SELECT number AS id, number AS on FROM numbers(128) ORDER BY id, on',
      limited: 'SELECT number AS id, number AS from FROM numbers(128) LIMIT 1 BY id, from',
      cte: 'WITH `on` AS (SELECT number AS id FROM numbers(128)) SELECT * FROM on',
      filtered: 'SELECT number AS id FROM (SELECT number, 1 AS `on` FROM numbers(128)) WHERE on',
      compared: 'SELECT number AS id FROM (SELECT number, 1 AS `from` FROM numbers(128)) WHERE 1 = from',
      logical: 'SELECT number AS id FROM (SELECT number, 1 AS `on` FROM numbers(128)) WHERE number < 128 AND on',
      product: 'SELECT number AS id FROM (SELECT number, 1 AS `from` FROM numbers(128)) ORDER BY 2 * from',
    }
    for (const [name, query] of Object.entries(partitioned)) {
      await appendFile(schema, `
        export const keys_${name} = table({ ...fields, name: 'expr_keys_${name}', columns: 'infer', partitionBy: 'id',
          as: '${query} SETTINGS max_partitions_per_insert_block=188' })
      `)
    }
    ok('generate', '--table', 'expr_*')
    ok('migrate', '--apply')
    for (const key of Object.keys(partitioned)) {
      const name = `expr_keys_${key}`
      await waitForTable(executor, database, name)
      expect(await executor.query(`SELECT toUInt32(count()) AS n FROM ${database}.${name}`)).toEqual([{ n: 128 }])
    }
    for (const [name, , expected] of expressions) {
      await waitForTable(executor, database, `expr_${name}`)
      expect(await ids(`${database}.expr_${name}`), name).toEqual(expected.map((value) => ({ value })))
    }
  }
), 180_000)

test('emitted Node runner requires an absent target for unjournaled generated loads', withSelect(
  async ({ cwd, config, database, executor, schema }) => {
    const target = `${database}.copy`
    const source = `${database}.source`
    const node = (args: string[]) => spawnWithTimeout(['node', ...args], { cwd })
    const generate = () => {
      const result = node([cli, 'generate', '--config', config, '--json'])
      expect(result.exitCode, formatTestDiagnostic('generate', result)).toBe(0)
    }
    const run = (unknown = false) => node(['--experimental-strip-types', '--input-type=module', '-e', `
      import { createLiveExecutor, getLiveEnv } from '${root}/packages/clickhouse/dist/e2e-testkit.js'
      import { runMigrations } from './runner.ts'
      const db = createLiveExecutor(getLiveEnv())
      const query = db.query.bind(db)
      if (${unknown}) db.query = sql => sql.startsWith('EXISTS TABLE') ? Promise.resolve([]) : query(sql)
      try {
        console.log(JSON.stringify(await runMigrations(db, { journalTable: '${database}.journal' })))
      } finally { await db.close() }
    `])
    const apply = () => {
      const result = run()
      expect(result.exitCode, formatTestDiagnostic('runMigrations', result)).toBe(0)
      return JSON.parse(result.stdout)
    }
    const ids = (table: string) => executor.query(`SELECT toUInt32(id) AS id FROM ${table} ORDER BY id`)
    await mkdir(join(cwd, 'node_modules/@chkit'), { recursive: true })
    await symlink(join(root, 'packages/core'), join(cwd, 'node_modules/@chkit/core'), 'dir')
    await writeFile(config, `
      import { codegen } from '${root}/packages/plugin-codegen/src/index.ts'
      export default {
        schema: '${schema}', migrationsDir: './migrations',
        plugins: [codegen({ emitMigrations: true, migrationsOutFile: './runner.ts' })],
      }
    `)
    await writeFile(schema, `
      import { table } from '${core}'
      const fields = { database: '${database}', engine: 'MergeTree', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }] }
      export const first = table({ ...fields, name: 'first', as: 'SELECT 7 AS id' })
    `)
    await executor.command(`CREATE DATABASE ${database}`)
    await mkdir(join(cwd, 'migrations'))
    await writeFile(join(cwd, 'migrations/000_manual.sql'), `CREATE TABLE IF NOT EXISTS ${database}.manual (id UInt64) ENGINE = MergeTree ORDER BY id AS SELECT 1 AS id;`)
    await executor.command(`CREATE TABLE ${database}.manual (id UInt64) ENGINE = MergeTree ORDER BY id`)
    await waitForTable(executor, database, 'manual')
    generate()
    await executor.command(`CREATE TABLE ${database}.first (id UInt64) ENGINE = MergeTree ORDER BY id`)
    await waitForTable(executor, database, 'first')
    expect(run().stderr).toContain('preserve the table')
    await executor.command(`RENAME TABLE ${database}.first TO ${database}.original`)
    await waitForTable(executor, database, 'original')
    expect(apply().applied).toHaveLength(1)
    expect(apply().skipped).toHaveLength(2)
    await waitForTable(executor, database, 'first')
    expect(await ids(`${database}.first`)).toEqual([{ id: 7 }])
    expect(await ids(`${database}.manual`)).toEqual([])
    await appendFile(schema, `export const copy = table({ ...fields, name: 'copy', as: 'SELECT id FROM ${source}' })`)
    generate()
    expect(run(true).stderr).toContain('Cannot confirm')
    const failed = run()
    expect(failed.exitCode).toBe(1)
    expect(failed.stderr).toContain('source')
    await executor.command(`CREATE TABLE IF NOT EXISTS ${target} (id UInt64) ENGINE = MergeTree ORDER BY id`)
    await executor.command(`CREATE TABLE ${source} (id UInt64) ENGINE = MergeTree ORDER BY id`)
    await waitForTable(executor, database, 'copy')
    await waitForTable(executor, database, 'source')
    await executor.command(`INSERT INTO ${source} VALUES (3), (8)`)
    expect(run().stderr).toContain('preserve the table')
    await executor.command(`INSERT INTO ${target} VALUES (99)`)
    expect(run().stderr).toContain('preserve the table')
    await executor.command(`RENAME TABLE ${target} TO ${database}.preserved`)
    await waitForTable(executor, database, 'preserved')
    expect(apply().applied).toHaveLength(1)
    expect(apply().skipped).toHaveLength(3)
    await waitForTable(executor, database, 'copy')
    expect(await ids(target)).toEqual([{ id: 3 }, { id: 8 }])
    expect(await ids(`${database}.preserved`)).toEqual([{ id: 99 }])
  }
), 120_000)
