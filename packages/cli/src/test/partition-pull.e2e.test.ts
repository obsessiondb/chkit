import { expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'
import { createLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic } from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'
import { CORE_ENTRY, createFixture, runCli } from './testkit.test'

test('adopting a pulled partition literal keeps the existing migration and table', async () => {
  const database = createPrefix('partition_pull')
  const db = createLiveExecutor(LOCAL_STACK_ENV)
  const dir = await mkdtemp(join(tmpdir(), 'chkit-partition-'))
  const schema = join(dir, 'schema.ts')
  const core = JSON.stringify(join(import.meta.dir, '../../../core/dist/index.js'))
  const cli = (command: string, ...flags: string[]) => {
    const entry = join(import.meta.dir, '../../dist/bin/chkit.js')
    const result = spawnWithTimeout(['node', entry, command, '--json', ...flags], { cwd: dir })
    expect(result.exitCode, formatTestDiagnostic(command, result)).toBe(0)
    return JSON.parse(result.stdout)
  }

  try {
    expect(await db.query(`
      SELECT arrayMap(x -> hex(x), ['\\x09', '\\t', '\\\\t', '\\n', '\\0', '\\xFF', 'ÿ', '\\xEF\\xBF\\xBD', '�']) AS bytes
    `)).toEqual([{ bytes: ['09', '09', '5C74', '0A', '00', 'FF', 'C3BF', 'EFBFBD', 'EFBFBD'] }])
    await db.command(`CREATE DATABASE ${database}`)
    await writeFile(join(dir, 'clickhouse.config.ts'), `export default ${JSON.stringify({
      schema,
      outDir: join(dir, 'chkit'),
      clickhouse: {
        url: LOCAL_STACK_ENV.clickhouseUrl,
        username: LOCAL_STACK_ENV.clickhouseUser,
        password: LOCAL_STACK_ENV.clickhousePassword,
        database,
      },
    })}`)
    const predicates = [
      ...['!=', '<', '<=', '>', '>=', 'LIKE', 'NOT LIKE'].map(op => `s ${op} ?`),
      "s IN (?, 'z')", "s NOT IN (?, 'z')", 'if(s != ?, 1, 0)',
      'toUInt64(s = ?) + 1', 'if(s = ?, -1, 0)', 'length(concat(s, ?)) % 3',
    ].map(expr => expr.replace('?', "'a\\x09b'"))
    predicates.push("s != 'A  B'", "s IN ('A  B', 'C')", "(s = 'A  B', id % 4)")
    const dateKey = 'toYYYYMM(`d  t`)'
    const wrapped = ['(id)', '(id % 4)', '((id % 4))', '((id % 4, id % 3))']
    await writeFile(schema, `
import { sql, table } from ${core}
const base = {
  database: '${database}', engine: 'MergeTree()', orderBy: ['id'],
  columns: [{ name: 'id', type: 'UInt32' }, { name: 's', type: 'String' }],
}
${[...predicates, ...wrapped].map((expr, i) => `export const op${i} = table({ ...base, name: 'op${i}', partitionBy: ${JSON.stringify(expr)} })`).join('\n')}
export const labels = table({ ...base, name: 'labels', partitionBy: 's = ‘A;--  B’' })
export const pairs = table({ ...base, name: 'pairs', partitionBy: '("id",s)' })
export const months = table({
  ...base, name: 'months', partitionBy: ${JSON.stringify(dateKey)},
  columns: [...base.columns, { name: 'd  t', type: 'Date' }, { name: 'd t', type: 'Date' }],
})
export const events = table({
  ...base, name: 'events', partitionBy: sql\`"s" = \${'a\\tb'}\`.sql,
})`)
    const { migrationFile, snapshotFile } = cli('generate', '--name', 'initial')
    const migration = await readFile(migrationFile, 'utf8')
    const snapshot = await readFile(snapshotFile, 'utf8')
    expect(migration).toContain(String.raw`PARTITION BY "s" = 'a\x09b'`)
    expect(JSON.parse(snapshot).definitions[0].partitionBy).toBe(String.raw`"s" = 'a\x09b'`)
    expect(migration).toContain("PARTITION BY s = 'A;--  B'")
    expect(migration).toContain('PARTITION BY ("id",s)')
    expect(migration).toContain(`PARTITION BY ${dateKey}`)
    for (const expr of [...predicates, ...wrapped]) expect(migration).toContain(`PARTITION BY ${expr}`)
    const replay = async () => {
      cli('migrate', '--execute')
      await db.command(`INSERT INTO ${database}.months VALUES (1, 'x', '2024-01-02', '2024-02-02')`)
      expect(await db.query(`SELECT _partition_id AS part FROM ${database}.months`)).toEqual([{ part: '202401' }])
      await db.command(`INSERT INTO ${database}.labels VALUES (1, 'A;--  B'), (2, 'A;-- B')`)
      expect(await db.query(`SELECT _partition_id AS part FROM ${database}.labels ORDER BY id`))
        .toEqual([{ part: '1' }, { part: '0' }])
      expect(await readFile(snapshotFile, 'utf8')).toBe(snapshot)
      expect(await readFile(migrationFile, 'utf8')).toBe(migration)
    }
    await replay()
    await dropDatabase(db, database)
    await db.command(`CREATE DATABASE ${database}`)
    await replay()
    await db.command(String.raw`INSERT INTO ${database}.events VALUES (1, 'a\tb'), (2, 'a\\tb')`)
    const rows = () => db.query(`
      SELECT (SELECT uuid FROM system.tables WHERE database = '${database}' AND name = 'events') AS uuid,
             id, hex(s) AS bytes, _partition_id AS part FROM ${database}.events ORDER BY id`)
    const original = await rows()
    expect(original).toMatchObject([{ id: 1, bytes: '610962', part: '1' }, { id: 2, bytes: '615C7462', part: '0' }])
    expect(cli('drift')).toMatchObject({ drifted: false })
    expect(cli('check', '--strict')).toMatchObject({ ok: true, drifted: false })

    const pulled = join(dir, 'pulled.ts')
    cli('pull', '--database', database, '--out-file', pulled)
    const source = (await readFile(pulled, 'utf8')).replace("'@chkit/core'", core)
    expect(source).toContain(String.raw`s = 'a\\tb'`)
    expect(source).toContain('partitionBy: "(id, s)"')
    expect(source).toContain(JSON.stringify(dateKey.replace('  ', '\\x20\\x20')))
    for (const expr of predicates) {
      const stored = expr.replace('\\x09', '\\t').replace('  ', '\\x20\\x20')
      expect(source).toContain(JSON.stringify(stored))
    }
    await writeFile(schema, source)
    expect(cli('generate', '--dryrun')).toMatchObject({ operationCount: 0, operations: [] })
    expect(await readFile(snapshotFile, 'utf8')).toBe(snapshot)
    expect(cli('generate')).toMatchObject({ operationCount: 0, migrationFile: null })
    expect(await readFile(migrationFile, 'utf8')).toBe(migration)
    expect(cli('check', '--strict')).toMatchObject({ ok: true, drifted: false, checksumMismatchCount: 0 })
    expect(JSON.parse(await readFile(snapshotFile, 'utf8')).definitions[0].partitionBy).toBe(String.raw`s = 'a\tb'`)

    await writeFile(schema, source.replace(String.raw`a\\tb`, String.raw`a\\nb`))
    expect(cli('generate', '--dryrun').operations).toMatchObject([
      { type: 'drop_table', risk: 'danger' }, { type: 'create_table' },
    ])
    expect(await rows()).toEqual(original)
  } finally {
    await dropDatabase(db, database)
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)

test('a lone surrogate in partitionBy cannot replace a valid snapshot or write a migration', async () => {
  const source = (key: string) => `import { table } from '${CORE_ENTRY}'
    export const events = table({
      database: 'app', name: 'events', engine: 'MergeTree()', orderBy: ['id'],
      columns: [{ name: 'id', type: 'UInt32' }, { name: 'd�', type: 'DateTime' }],
      partitionBy: ${JSON.stringify(key)},
    })`
  const fixture = await createFixture(source('toYYYYMM(`d�`)'))
  const args = ['--config', fixture.configPath, '--json']
  try {
    const generated = runCli(['generate', ...args])
    expect(generated.exitCode, formatTestDiagnostic('generate', generated)).toBe(0)
    const { snapshotFile, migrationFile } = JSON.parse(generated.stdout)
    const snapshot = await readFile(snapshotFile, 'utf8')
    const migration = await readFile(migrationFile, 'utf8')
    const files = await readdir(fixture.migrationsDir)
    await writeFile(fixture.schemaPath, source('toYYYYMM(`d\ud800`)'))
    for (const command of [['generate', '--dryrun'], ['generate'], ['snapshot', 'rebuild']]) {
      const result = runCli([...command, ...args])
      expect(result.exitCode, formatTestDiagnostic(command.join(' '), result)).toBe(1)
      expect(JSON.parse(result.stdout).issues).toMatchObject([{ code: 'invalid_partition_unicode' }])
    }
    expect(await readFile(snapshotFile, 'utf8')).toBe(snapshot)
    expect(await readFile(migrationFile, 'utf8')).toBe(migration)
    expect(await readdir(fixture.migrationsDir)).toEqual(files)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 60_000)

test('legacy collapsed partition whitespace requires review before writing artifacts', async () => {
  const source = (label: string, name = 'events') => `import { table } from '${CORE_ENTRY}'
    export const events = table({
      database: 'app', name: '${name}', engine: 'MergeTree()', orderBy: ['ts'],
      ${name === 'events' ? '' : "renamedFrom: { name: 'events' },"}
      columns: [{ name: 'ts', type: 'DateTime' }, { name: 's', type: 'String' }],
      partitionBy: "s = '${label}'",
      ttl: "ts + INTERVAL 1 DAY DELETE WHERE s = '${name === 'events' ? 'A B' : label}'",
    })`
  const fixture = await createFixture(source('A B'))
  const args = ['--config', fixture.configPath, '--json']
  try {
    const result = runCli(['generate', ...args])
    expect(result.exitCode, formatTestDiagnostic('generate', result)).toBe(0)
    const { snapshotFile } = JSON.parse(result.stdout)
    const snapshot = await readFile(snapshotFile, 'utf8')
    const migrations = await readdir(fixture.migrationsDir)
    await writeFile(fixture.schemaPath, source('A  B'))
    for (const command of [['generate', '--dryrun'], ['generate'], ['snapshot', 'rebuild']]) {
      const rejected = runCli([...command, ...args])
      expect(rejected.exitCode, formatTestDiagnostic(command.join(' '), rejected)).toBe(1)
      const { issues } = JSON.parse(rejected.stdout)
      expect(issues).toMatchObject([{ code: 'ambiguous_partition_whitespace' }])
      expect(issues[0].message).toContain("s = 'A B'")
      expect(issues[0].message).toContain("s = 'A  B'")
    }
    expect(await readFile(snapshotFile, 'utf8')).toBe(snapshot)
    await writeFile(fixture.schemaPath, source('A  B', 'renamed'))
    const rejected = runCli(['snapshot', 'rebuild', ...args])
    expect(rejected.exitCode, formatTestDiagnostic('snapshot rebuild', rejected)).toBe(1)
    expect(JSON.parse(rejected.stdout).issues).toMatchObject([
      { name: 'renamed', code: 'ambiguous_ttl_whitespace' },
      { name: 'renamed', code: 'ambiguous_partition_whitespace' },
    ])
    expect(await readFile(snapshotFile, 'utf8')).toBe(snapshot)
    expect(await readdir(fixture.migrationsDir)).toEqual(migrations)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 60_000)
