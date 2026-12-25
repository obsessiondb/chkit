import { expect, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  createJournalTableName, createLiveExecutor, createPrefix, dropDatabase,
  formatTestDiagnostic, getLiveEnv, waitForTable, waitForColumn, waitForView,
} from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'

const root = join(import.meta.dir, '../../../..')
const cli = join(root, 'packages/cli/dist/bin/chkit.js')
const core = join(root, 'packages/core/dist/index.js')

test('initial SELECT is ordered, pinned and replayed only from the original migration', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'chkit-select-'))
  const database = `${createPrefix('ctas')}db`
  const env = getLiveEnv()
  const executor = createLiveExecutor(env)
  const config = join(cwd, 'clickhouse.config.ts')
  const schema = join(cwd, 'schema.ts')
  const configure = (live: boolean, cluster?: string) => {
    const connection = {
      cluster, url: env.clickhouseUrl, database: env.clickhouseDatabase,
      username: env.clickhouseUser, password: env.clickhousePassword,
    }
    return writeFile(config, `
      import { codegen } from '${root}/packages/plugin-codegen/src/index.ts'
      export default {
        schema: '${schema}',
        clickhouse: ${live ? JSON.stringify(connection) : 'undefined'},
        plugins: [codegen({ outFile: './types.ts' })],
      }
    `)
  }
  const write = (infer: boolean, query: string, name = 'a_copy', renamedFrom?: string) => writeFile(schema, `
    import { table, sql } from '${core}'
    const fields = { database: '${database}', engine: 'MergeTree', orderBy: ['id'] }
    const columns = [{ name: 'id', type: 'UInt64' }]
    export const source = table({ ...fields, name: 'z_source', columns, as: sql\`SELECT number AS id FROM numbers(3)\` })
    export const copy = table({ ...fields, name: '${name}', renamedFrom: ${renamedFrom ? JSON.stringify({ name: renamedFrom }) : 'undefined'}, columns: ${infer ? "'infer'" : 'columns'}, as: ${JSON.stringify(query)} })
  `)
  let journal = createJournalTableName('ctas')
  const run = (...args: string[]) => spawnWithTimeout(['node', cli, ...args, '--config', config, '--json'], {
    cwd, env: { CHKIT_JOURNAL_TABLE: journal },
  })
  const ok = (...args: string[]) => {
    const result = run(...args)
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(0)
    return JSON.parse(result.stdout)
  }
  const rows = () => executor.query(`SELECT toUInt32(id) AS value FROM ${database}.a_copy ORDER BY id`)
  const original = `SELECT id FROM ${database}.z_source WHERE id < 2`
  const edited = `SELECT id FROM ${database}.z_source WHERE id > 0`
  try {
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
    const missing = spawnWithTimeout(['node', cli, 'generate', '--config', config, '--json'], {
      cwd, env: { CHKIT_JOURNAL_TABLE: journal, CHKIT_DEBUG: '1' },
    })
    // ClickHouse 24.3 requires parentheses around the inference query.
    expect(missing.stderr.match(/query: DESCRIBE /g)).toHaveLength(1)
    expect(missing.stderr).toContain(`DESCRIBE (${original}`)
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
    journal = createJournalTableName('replay')
    ok('migrate', '--apply')
    await waitForTable(executor, database, 'a_copy')
    expect(await rows()).toEqual([{ value: 0 }, { value: 1 }])
    expect(ok('drift').drifted).toBe(false)
    await write(true, `SELECT id, toUInt8(1) AS extra FROM ${database}.z_source`)
    expect(ok('generate', '--dryrun').operations[0].sql).toContain('ADD COLUMN')
    await write(true, `SELECT * FROM ${database}.z_source`, 'wider')
    const wider = await readFile(schema, 'utf8')
    await writeFile(schema, wider.replace("name: 'z_source', columns,", "name: 'z_source', columns: [...columns, { name: 'amount', type: 'UInt64' }],"))
    expect(run('generate', '--dryrun').stdout).toContain('separate migrations')
    const orders = async (projection: string) => {
      await write(true, edited)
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
    const ids = (name: string) => executor.query(`SELECT toUInt32(id) AS value FROM ${name} ORDER BY id`)
    expect(await ids(destination)).toEqual([{ value: 7 }, { value: 8 }])
    expect(await ids(`${database}.preserved`)).toEqual([{ value: 99 }])
    expect(await rows()).toEqual([{ value: 0 }, { value: 1 }])
    for (const [name, clause] of [
      ['partitioned', 'GROUP BY ALL'],
      ['ordered', 'ORDER BY ALL'],
      ['descending', 'ORDER BY ALL DESC'],
      ['wild_order', 'ORDER BY *'],
      ['wild_group', 'GROUP BY *'],
      ['wild_limit', 'LIMIT 1 BY *'],
    ] as const) {
      await appendFile(schema, `
        export const ${name} = table({ ...fields, name: '${name}', columns: 'infer', partitionBy: 'id',
          as: 'SELECT number AS id FROM numbers(101) ${clause} SETTINGS use_query_cache, max_partitions_per_insert_block = 500' })
      `)
      ok('generate', '--table', name)
      ok('migrate', '--apply')
      await waitForTable(executor, database, name)
      expect(await executor.query(`SELECT toUInt32(count()) AS n FROM ${database}.${name}`)).toEqual([{ n: 101 }])
    }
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
      ['case_then', 'WITH 1 AS settings SELECT 1 AS id WHERE CASE WHEN settings THEN settings END = 1', [1]],
      ['distinct_from', 'WITH 1 AS settings SELECT 1 IS DISTINCT FROM 2 AND settings id', [1]],
      ['trailing_comma', 'WITH settings AS (SELECT 1 AS id, 2 AS value) SELECT id, value, FROM settings s', [1]],
      ['negated_clause', 'WITH 1 AS settings SELECT NOT settings id SETTINGS use_query_cache, max_threads = 1', [0]],
      ['product', 'SELECT a * settings id, n = 1 AS same FROM (SELECT 3 AS a, 5 AS settings, 1 AS n)', [15]],
      ['arithmetic', 'SELECT a + settings id, n = 1 AS same FROM (SELECT 2 AS a, 5 AS settings, 1 AS n)', [7]],
      ['all_columns', 'SELECT ALL settings id, n = 1 AS same FROM (SELECT 7 AS settings, 1 AS n)', [7]],
      ['equality', 'SELECT settings id, n = 1 AS same FROM (SELECT toUInt64(7) AS settings, toUInt8(1) AS n)', [7]],
      ['sorted', 'SELECT id FROM (SELECT number AS id, number % 2 AS settings FROM numbers(5)) ORDER BY settings DESC, id = 1', [0, 1, 2, 3, 4]],
      ['widened', 'SELECT toUInt8(1) AS id SETTINGS max_threads = 1 UNION ALL SELECT toUInt16(2) AS id', [1, 2]],
      ['commented_set', 'WITH 1 AS n SELECT n AS id /* keep */ UNION ALL -- next\nSELECT 2 AS id', [1, 2]],
      ['grouped', 'SELECT number AS id FROM numbers(3) UNION ALL SELECT number AS id FROM numbers(10, 3) SETTINGS max_threads = 1 INTERSECT SELECT number AS id FROM numbers(11, 1)', [0, 1, 2, 11]],
      ['remaining', 'SELECT number AS id FROM numbers(3) SETTINGS max_threads = 1 EXCEPT SELECT toUInt64(1) AS id', [0, 2]],
    ] as const
    for (const [name, query] of expressions) {
      await appendFile(schema, `
        export const expr_${name} = table({ ...fields, name: 'expr_${name}', columns: 'infer', as: ${JSON.stringify(query)} })
      `)
    }
    const partitioned = {
      alias_then: 'SELECT number AS id FROM numbers(128) then',
      alias_when: 'SELECT number AS id FROM numbers(128) when',
      alias_and: 'SELECT id FROM (SELECT number AS id FROM numbers(128)) and',
      comma_join: 'SELECT x.number AS id FROM numbers(128) x, numbers(1) then',
      second: 'SELECT arrayJoin(range(128)) AS id, 7 then',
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
      if (key === 'second') {
        expect(await executor.query(`SELECT toUInt32(sum(id)) AS ids, toUInt32(sum(\`then\`)) AS total FROM ${database}.${name}`))
          .toEqual([{ ids: 8128, total: 896 }])
      }
      expect(await executor.query(`SELECT toUInt32(count()) AS n FROM ${database}.${name}`)).toEqual([{ n: 128 }])
    }
    for (const [name, , expected] of expressions) {
      await waitForTable(executor, database, `expr_${name}`)
      expect(await ids(`${database}.expr_${name}`), name).toEqual(expected.map((value) => ({ value })))
    }
    for (const [name, projection] of [
      ['first_column', "settings id, 'first' AS title"],
      ['qualified_column', "s.settings id, 'first' AS title"],
      ['later_column', "'first' AS title, settings id, 1 AS extra"],
    ] as const) {
      await write(true, `SELECT ${projection} FROM (SELECT toUInt64(7) AS settings) AS s`, name)
      ok('generate', '--table', name)
      ok('migrate', '--apply')
      await waitForTable(executor, database, name)
      expect(await executor.query(`SELECT toUInt32(id) AS id, title FROM ${database}.${name}`)).toEqual([{ id: 7, title: 'first' }])
    }
    await write(true, "WITH settings AS (SELECT toUInt64(7) AS n) SELECT s.n AS id, t.t AS title FROM settings s, (SELECT 'joined' AS t) t", 'joined')
    ok('generate', '--table', 'joined')
    ok('migrate', '--apply')
    await waitForTable(executor, database, 'joined')
    expect(await executor.query(`SELECT toUInt32(id) AS id, title FROM ${database}.joined`)).toEqual([{ id: 7, title: 'joined' }])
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
    ok('generate', '--table', 'hooked')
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
    await configure(true)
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
  } finally {
    await dropDatabase(executor, database)
    await executor.close()
    await rm(cwd, { recursive: true, force: true })
  }
}, 180_000)

test('emitted Node runner requires an absent target for unjournaled generated loads', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'chkit-runner-'))
  const database = `${createPrefix('runner')}db`
  const executor = createLiveExecutor(getLiveEnv())
  const config = join(cwd, 'clickhouse.config.ts')
  const schema = join(cwd, 'schema.ts')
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
  try {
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
  } finally {
    await dropDatabase(executor, database)
    await executor.close()
    await rm(cwd, { recursive: true, force: true })
  }
}, 120_000)

test('scoped inference follows both sides of a rename before pinning a query', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'chkit-rename-select-'))
  const database = `${createPrefix('rename_select')}db`
  const destination = `${database}_moved`
  const env = getLiveEnv()
  const executor = createLiveExecutor(env)
  const config = join(cwd, 'clickhouse.config.ts')
  const journal = createJournalTableName('rename_select')
  const run = (...args: string[]) => spawnWithTimeout(['node', cli, ...args, '--config', config, '--json'], {
    cwd, env: { CHKIT_JOURNAL_TABLE: journal },
  })
  const ok = (...args: string[]) => {
    const result = run(...args)
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(0)
    return JSON.parse(result.stdout)
  }
  const configure = (live: boolean) => writeFile(config, `
    export default { schema: './schema.ts', clickhouse: ${live ? JSON.stringify({
      url: env.clickhouseUrl, database: env.clickhouseDatabase, username: env.clickhouseUser, password: env.clickhousePassword,
    }) : 'undefined'} }
  `)
  const initial = 'SELECT toUInt64(7) AS id'
  const tables = ['dsl', 'cli', 'explicit'].map((name) => ({
    name: `old_${name}`, database, engine: 'MergeTree', orderBy: ['id'], as: initial,
    columns: name === 'explicit' ? [{ name: 'id', type: 'UInt64' }] : 'infer',
  }))
  const schema = (definitions: object[]) => writeFile(join(cwd, 'schema.ts'), `
    import { table } from '${core}'
    export const definitions = ${JSON.stringify(definitions)}.map(def => table(def))
  `)
  try {
    await configure(true)
    await schema(tables)
    ok('generate')
    ok('migrate', '--apply')
    await executor.command(`CREATE DATABASE ${destination}`)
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
      ok('migrate', '--apply')
      await waitForColumn(executor, db, name, 'v')
      expect(await executor.query(`SELECT toUInt32(id) AS id, v FROM ${to}`)).toEqual([{ id: 7, v: 0 }])
      tables[i] = changed
      await configure(false)
      expect(ok('generate', '--dryrun')).toMatchObject({ operationCount: 0, warnings: [] })
    }
  } finally {
    await dropDatabase(executor, database)
    await dropDatabase(executor, destination)
    await executor.close()
    await rm(cwd, { recursive: true, force: true })
  }
}, 120_000)

test('a regenerated load must find an absent destination even under a new filename', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'chkit-reload-'))
  const database = `${createPrefix('reload')}db`
  const env = getLiveEnv()
  const executor = createLiveExecutor(env)
  const config = join(cwd, 'clickhouse.config.ts')
  const schema = join(cwd, 'schema.ts')
  const journal = createJournalTableName('reload')
  const run = (...args: string[]) => spawnWithTimeout(['node', cli, ...args, '--config', config, '--json'], {
    cwd, env: { CHKIT_JOURNAL_TABLE: journal },
  })
  const ok = (...args: string[]) => {
    const result = run(...args)
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(0)
    return JSON.parse(result.stdout)
  }
  const initial = `
    import { table } from '${core}'
    const fields = { database: '${database}', engine: 'MergeTree', orderBy: ['id'] }
    const columns = [{ name: 'id', type: 'UInt64' }]
    const daily = table({ ...fields, name: 'daily', columns: 'infer', as: 'SELECT number AS id FROM numbers(3)' })
    export const inferred = table({ ...daily, name: 'inferred' })
    export const explicit = table({ ...daily, name: 'explicit', columns })
  `
  const target = `${database}.copy`
  const ids = (name: string) => executor.query(`SELECT toUInt32(id) AS value FROM ${database}.${name} ORDER BY id`)
  const rows = [{ value: 0 }, { value: 1 }, { value: 2 }]
  try {
    await writeFile(config, `export default { schema: './schema.ts', clickhouse: ${JSON.stringify({
      url: env.clickhouseUrl, database: env.clickhouseDatabase, username: env.clickhouseUser, password: env.clickhousePassword,
    })} }`)
    await writeFile(schema, initial)
    const { snapshotFile } = ok('generate')
    const snapshot = await readFile(snapshotFile)
    ok('migrate', '--apply')
    expect(await ids('explicit')).toEqual(rows)
    expect(await ids('inferred')).toEqual(rows)
    await appendFile(schema, `export const copy = table({ ...fields, name: 'copy', columns, as: 'SELECT id FROM ${database}.missing' })`)
    const failed = ok('generate', '--name', 'original')
    expect(run('migrate', '--apply').exitCode).toBe(1)
    await executor.command(`CREATE TABLE IF NOT EXISTS ${target} (id UInt64) ENGINE = MergeTree ORDER BY id`)
    await waitForTable(executor, database, 'copy')
    await executor.command(`INSERT INTO ${target} VALUES (99)`)
    ok('migrate', '--abandon', basename(failed.migrationFile), '--apply')
    await rm(failed.migrationFile)
    await writeFile(snapshotFile, snapshot)
    await writeFile(schema, initial + "export const copy = table({ ...daily, name: 'copy', columns })")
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
  } finally {
    await dropDatabase(executor, database)
    await rm(cwd, { recursive: true, force: true })
  }
}, 120_000)
