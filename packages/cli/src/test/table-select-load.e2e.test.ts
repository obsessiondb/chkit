import { expect, test } from 'bun:test'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { formatTestDiagnostic, waitForTable, waitForView, waitForColumn } from './e2e-testkit.js'
import { core } from './built-cli-fixture.js'
import { withSelect } from './table-select-fixture.js'

test('inferred loads track view order, drift and changed result types', withSelect(
  async ({ configure, writeWithDatabase: write, schema, database, executor, ok, run }) => {
    await configure(true)
    const orders = async (projection: string) => {
      await write(true, 'SELECT number AS id FROM numbers(2)')
      await appendFile(schema, `
        import { view } from '${core}'
        export const orders = view({ database: fields.database, name: 'orders',
          as: 'SELECT ${projection} FROM (SELECT 30 AS id, 1250 AS amount)' })
      `)
    }
    const archive = `export const archive = table({ ...fields, name: 'archive',
      sampleBy: sql\`id\`, columns: 'infer', as: 'SELECT * FROM ${database}.orders' })`
    await orders('id, amount')
    ok('generate')
    ok('migrate', '--apply')
    await waitForView(executor, database, 'orders')
    await orders('amount, id')
    await appendFile(schema, archive)
    expect(run('generate', '--dryrun').stdout).toContain('separate migrations')
    expect(ok('generate', '--dryrun', '--table', 'archive').operations.at(-1).type).toBe('create_table')
    // Leave the reordered view pending so DESCRIBE still reports id first.
    await orders('amount, id')
    ok('generate')
    await appendFile(schema, archive)
    ok('generate')
    ok('migrate', '--apply', '--allow-destructive')
    await waitForTable(executor, database, 'archive')
    expect(await executor.query(`SELECT id, amount FROM ${database}.archive`)).toEqual([{ id: 30, amount: 1250 }])
    expect(ok('drift').drifted).toBe(false)
    await executor.command(`ALTER TABLE ${database}.a_copy ADD COLUMN unexpected UInt8`)
    await waitForColumn(executor, database, 'a_copy', 'unexpected')
    expect(ok('drift').drifted).toBe(true)
    await orders('id, 1.75 AS amount')
    ok('generate')
    await appendFile(schema, `
      export const prices = table({ ...fields, name: 'prices', columns: 'infer',
        as: 'SELECT toInt32(0) AS id SETTINGS max_threads = 1 UNION ALL SELECT amount AS id FROM ${database}.orders' })
    `)
    ok('generate')
    const mismatch = run('migrate', '--apply', '--allow-destructive')
    expect(mismatch.exitCode, formatTestDiagnostic('changed result type', mismatch)).toBe(1)
    expect(mismatch.stdout + mismatch.stderr).toContain('Inferred SELECT types changed')
  }
), 180_000)

test('scoped loads preserve existing rows through explicit retry', withSelect(
  async ({ cwd, schema, database, executor, configure, writeWithDatabase: write, original, rows, ids, ok, run }) => {
    await configure(true)
    await write(false, original)
    ok('generate')
    ok('migrate', '--apply')
    await waitForTable(executor, database, 'a_copy')
    const initial = `SELECT id, toString(id) AS label FROM ${database}.z_source`
    await write(true, initial, 'b_new')
    await appendFile(schema, `
      export const later = table({ ...fields, name: 'later', columns: 'infer', as: 'SELECT id FROM ${database}.missing' })
    `)
    const inferred = ok('generate', '--table', 'b_new')
    expect(await readFile(inferred.migrationFile, 'utf8')).toContain('`label` String')
    expect(await readFile(join(cwd, 'types.ts'), 'utf8')).toContain('label')
    ok('migrate', '--apply')
    await waitForTable(executor, database, 'b_new')
    expect(await executor.query(`SELECT label FROM ${database}.b_new ORDER BY id`)).toEqual([
      { label: '0' }, { label: '1' }, { label: '2' },
    ])
    await write(false, `SELECT id FROM ${database}.missing`, 'failed_load')
    const load = ok('generate', '--table', 'failed_load')
    const failed = run('migrate', '--apply')
    expect(failed.exitCode).toBe(1)
    expect(failed.stdout + failed.stderr).toContain('missing')
    const destination = `${database}.failed_load`
    // 26.3 leaves the destination after this failure. Other versions can remove it.
    await executor.command(`CREATE TABLE IF NOT EXISTS ${destination} (id UInt64) ENGINE = MergeTree ORDER BY id`)
    await waitForTable(executor, database, 'failed_load')
    await executor.command(`INSERT INTO ${destination} VALUES (99)`)
    await executor.command(`CREATE TABLE ${database}.missing (id UInt64) ENGINE = MergeTree ORDER BY id`)
    await waitForTable(executor, database, 'missing')
    await executor.command(`INSERT INTO ${database}.missing VALUES (7), (8)`)
    const retry = ['--retry', basename(load.migrationFile)]
    for (const args of [[], retry]) {
      const blocked = run('migrate', '--apply', ...args)
      expect(blocked.exitCode, formatTestDiagnostic('blocked retry', blocked)).toBe(1)
      expect(blocked.stdout + blocked.stderr).toContain('preserve the table')
    }
    await executor.command(`RENAME TABLE ${destination} TO ${database}.preserved`)
    await waitForTable(executor, database, 'preserved')
    ok('migrate', '--apply', ...retry)
    ok('migrate', '--apply')
    expect(await ids(destination)).toEqual([{ value: 7 }, { value: 8 }])
    expect(await ids(`${database}.preserved`)).toEqual([{ value: 99 }])
    expect(await rows()).toEqual([{ value: 0 }, { value: 1 }])
  }
), 180_000)

test('scoped generation preserves raw inferred definitions across hooks', withSelect(
  async ({ cwd, config, schema, database, executor, configure, writeWithDatabase: write, edited, ok }) => {
    await configure(true)
    await write(false, edited)
    ok('generate', '--table', 'z_source')
    ok('migrate', '--apply')
    await waitForTable(executor, database, 'z_source')
    await write(true, edited, 'hooked')
    const withHook = (text: string) => text.replace('plugins: [', `plugins: [{ plugin: {
      manifest: { name: 'extra-column', apiVersion: 1 },
      hooks: { onSchemaLoaded({ definitions }) {
        const table = definitions.find(def => def.name === 'hooked')
        if (!table) return
        if (table.columns.length !== 1 || table.indexes?.length || table.projections?.length || table.constraints?.length) throw new Error('expected raw definition')
        table.columns.push({ name: 'computed', type: 'UInt64', defaultKind: 'MATERIALIZED', default: { expression: 'id + 1' } })
        table.indexes = [{ name: 'by_id', expression: 'id', type: 'minmax', granularity: 1 }]
        table.projections = [{ name: 'project_id', query: 'SELECT id ORDER BY id' }]
        table.constraints = [{ name: 'positive', check: 'id > 0' }]
      } }
    } }, `)
    await writeFile(config, withHook(await readFile(config, 'utf8')))
    const { snapshotFile } = ok('generate', '--table', 'hooked')
    expect(ok('generate', '--table', 'hooked', '--dryrun').operations).toEqual([])
    expect(await readFile(join(cwd, 'types.ts'), 'utf8')).not.toContain('computed')
    ok('codegen', '--check')
    ok('migrate', '--apply')
    await waitForTable(executor, database, 'hooked')
    expect(await executor.query(`SELECT toUInt32(computed) AS value FROM ${database}.hooked ORDER BY id`)).toEqual([{ value: 2 }, { value: 3 }])
    const hookedEntry = async () => JSON.stringify(JSON.parse(await readFile(snapshotFile, 'utf8')).definitions
      .find((def: { name: string }) => def.name === 'hooked'))
    const beforeScope = await hookedEntry()
    expect(beforeScope).toContain('by_id')
    await configure(false)
    await writeFile(config, withHook(await readFile(config, 'utf8')))
    for (const query of [edited, `SELECT id FROM ${database}.gone`]) {
      await write(true, query, 'hooked')
      await appendFile(schema, `export const other = table({ ...fields, name: 'other', columns, comment: '${query}' })`)
      expect(ok('generate', '--table', 'other').operationCount).toBeGreaterThan(0)
      expect(await hookedEntry()).toBe(beforeScope)
      const types = await readFile(join(cwd, 'types.ts'), 'utf8')
      expect(types).toContain('Hooked')
      expect(types).not.toContain('computed')
    }
    await write(false, edited, 'hooked')
    ok('generate', '--table', 'hooked')
    const explicitEntry = await hookedEntry()
    expect(explicitEntry).not.toContain('inferredColumns')
    const priorRow = (await readFile(join(cwd, 'types.ts'), 'utf8')).match(/export type \w*HookedRow = \{[^}]+\}/)?.[0]
    expect(priorRow).toContain('id:')
    await write(true, `SELECT id FROM ${database}.gone`, 'hooked')
    await appendFile(schema, `export const other = table({ ...fields, name: 'other', columns: [...columns, { name: 'added', type: 'UInt8' }] })`)
    ok('generate', '--table', 'other')
    expect(await hookedEntry()).toBe(explicitEntry)
    const scopedTypes = await readFile(join(cwd, 'types.ts'), 'utf8')
    expect(scopedTypes).toContain('Hooked')
    expect(scopedTypes).toContain('added')
    expect(scopedTypes).toContain(priorRow ?? '')
  }
), 180_000)

test('initial SELECT with wildcard keys and settings columns', withSelect(
  async ({ schema, headerWithDatabase, executor, database, configure, ok }) => {
    await configure(true)
    await writeFile(schema, headerWithDatabase)
    const keys = [
      ['partitioned', 'GROUP BY ALL'],
      ['ordered', 'ORDER BY ALL'],
      ['descending', 'ORDER BY ALL DESC'],
      ['wild_order', 'ORDER BY *'],
      ['wild_group', 'GROUP BY *'],
      ['wild_limit', 'LIMIT 1 BY *'],
    ] as const
    for (const [name, clause] of keys) {
      await appendFile(schema, `
        export const ${name} = table({ ...fields, name: '${name}', columns: 'infer', partitionBy: 'id',
          as: 'SELECT number AS id FROM numbers(101) ${clause} SETTINGS use_query_cache, max_partitions_per_insert_block = 500' })
      `)
    }
    const columns = {
      first_column: "SELECT settings id, 'first' AS title FROM (SELECT toUInt64(7) AS settings) AS s",
      qualified_column: "SELECT s.settings id, 'first' AS title FROM (SELECT toUInt64(7) AS settings) AS s",
      later_column: "SELECT 'first' AS title, settings id, 1 AS extra FROM (SELECT toUInt64(7) AS settings) AS s",
      joined: "WITH settings AS (SELECT toUInt64(7) AS n) SELECT s.n AS id, t.t AS title FROM settings s, (SELECT 'joined' AS t) t",
    }
    for (const [name, query] of Object.entries(columns)) {
      await appendFile(schema, `
        export const ${name} = table({ ...fields, name: '${name}', columns: 'infer', as: ${JSON.stringify(query)} })
      `)
    }
    ok('generate')
    ok('migrate', '--apply')
    for (const [name] of keys) {
      await waitForTable(executor, database, name)
      expect(await executor.query(`SELECT toUInt32(count()) AS n FROM ${database}.${name}`)).toEqual([{ n: 101 }])
    }
    for (const name of Object.keys(columns)) {
      await waitForTable(executor, database, name)
      expect(await executor.query(`SELECT toUInt32(id) AS id, title FROM ${database}.${name}`)).toEqual([{ id: 7, title: name === 'joined' ? 'joined' : 'first' }])
    }
  }
), 180_000)
