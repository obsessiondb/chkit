import { expect, test } from 'bun:test'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'

import { formatTestDiagnostic } from './e2e-testkit.js'
import { CORE_ENTRY, createFixture, runCli } from './testkit.test'

const schema = `import { table, dictionary } from '${CORE_ENTRY}'
const fields = { database: 'app', engine: 'MergeTree', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }] }
const lookup = { database: 'app', attributes: fields.columns, primaryKey: ['id'],
  source: "FILE(path '/dev/null' format 'CSV')", layout: 'FLAT()', lifetime: '300' }
`
const original = "export const events = table({ ...fields, name: 'events' })"
const unrelated = "export const other = table({ ...fields, name: 'other' })"

test.each(['schema', 'cli'])('rejects active %s rename source reuse offline before writing either endpoint', async (mode) => {
  const fixture = await createFixture(schema + original)
  const generate = (...args: string[]) => runCli(['generate', '--config', fixture.configPath, '--json', ...args])
  const database = mode === 'schema' ? 'app' : 'archive'
  const hint = mode === 'schema' ? "renamedFrom: { name: 'events' }" : ''
  const flags = mode === 'cli' ? ['--rename-table', 'app.events=archive.events_old'] : []
  const target = `export const archive = table({ ...fields, database: '${database}', name: 'events_old', ${hint} })`
  try {
    const init = generate('--migration-id', '20260101000000')
    expect(init.exitCode, formatTestDiagnostic('init', init)).toBe(0)
    const { snapshotFile, migrationFile } = JSON.parse(init.stdout)
    const snapshot = await readFile(snapshotFile, 'utf8')
    const sql = await readFile(migrationFile, 'utf8')
    const files = await readdir(fixture.migrationsDir)
    const replacement = "export const events = table({ ...fields, name: 'events', as: 'SELECT 42 AS id' })"
    await writeFile(fixture.schemaPath, [schema, target, replacement, unrelated].join('\n'))
    for (const args of [[], ['--dryrun'], ['--table', 'app.events'], ['--table', `${database}.events_old`]]) {
      const result = generate(...flags, ...args)
      expect(result.exitCode, formatTestDiagnostic('reuse', result)).toBe(1)
      expect(result.stderr).toContain('app.events')
      expect(result.stderr).toContain(`${database}.events_old`)
      expect(result.stderr).toContain('two migrations')
      expect(result.stderr).toContain(mode === 'schema' ? 'renamedFrom' : '--rename-table')
    }
    expect(await readFile(snapshotFile, 'utf8')).toBe(snapshot)
    expect(await readFile(migrationFile, 'utf8')).toBe(sql)
    expect(await readdir(fixture.migrationsDir)).toEqual(files)

    const scoped = generate(...flags, '--table', 'other', '--migration-id', '20260101000001')
    expect(scoped.exitCode, formatTestDiagnostic('unrelated', scoped)).toBe(0)
    const definitions = JSON.parse(await readFile(snapshotFile, 'utf8')).definitions
    expect(definitions).toEqual([JSON.parse(snapshot).definitions[0], expect.objectContaining({ name: 'other' })])
    await writeFile(fixture.schemaPath, [schema, target, original, unrelated].join('\n'))
    expect(generate(...flags).stderr).toContain('two migrations')
    await writeFile(fixture.schemaPath, [schema, target, replacement.replace('...fields,', "...fields, columns: 'infer',"), unrelated].join('\n'))
    expect(generate(...flags).stderr).toContain('two migrations')
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('a previous target blocks a rename, but a hint without a previous source stays inactive', async () => {
  const target = "export const archive = table({ ...fields, name: 'events_old', renamedFrom: { name: 'events' } })"
  const fixture = await createFixture(schema + target)
  const generate = (...args: string[]) => runCli(['generate', '--config', fixture.configPath, '--json', ...args])
  try {
    expect(generate('--migration-id', '20260101000000').exitCode).toBe(0)
    expect(JSON.parse(generate('--dryrun').stdout).operations).toEqual([])
    await writeFile(fixture.schemaPath, [schema, target, original].join('\n'))
    const add = generate('--migration-id', '20260101000001')
    expect(add.exitCode, formatTestDiagnostic('inactive hint', add)).toBe(0)
    await writeFile(fixture.schemaPath, schema + target)
    const collision = generate()
    expect(collision.exitCode).toBe(1)
    expect(collision.stderr).toContain('app.events_old already exists')
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('dictionary renames reject reuse and replacement, leaving unrelated scoped work available', async () => {
  const source = "export const current = dictionary({ ...lookup, name: 'events' })"
  const target = "export const archive = dictionary({ ...lookup, name: 'events_old' })"
  const fixture = await createFixture(schema + source)
  const generate = (...args: string[]) => runCli(['generate', '--config', fixture.configPath, '--json', ...args])
  try {
    expect(generate('--migration-id', '20260101000000').exitCode).toBe(0)
    await writeFile(fixture.schemaPath, [schema, source, target, unrelated].join('\n'))
    expect(generate('--rename-dictionary', 'app.events=app.events_old').stderr).toContain('two migrations')
    const hinted = target.replace('...lookup,', "...lookup, renamedFrom: { name: 'events' },")
    await writeFile(fixture.schemaPath, [schema, source, hinted, unrelated].join('\n'))
    expect(generate().stderr).toContain('two migrations')
    await writeFile(fixture.schemaPath, [schema, hinted.replace('...lookup,', "...lookup, lifetime: '600',"), unrelated].join('\n'))
    const changed = generate()
    expect(changed.exitCode).toBe(1)
    expect(changed.stderr).toContain('dictionary replacement')
    expect(changed.stderr).toContain('two migrations')
    expect(await readdir(fixture.migrationsDir)).toHaveLength(1)
    const scoped = generate('--table', 'other', '--dryrun')
    expect(scoped.exitCode, formatTestDiagnostic('unrelated', scoped)).toBe(0)
    expect(JSON.parse(scoped.stdout).operations).toMatchObject([{ key: 'database:app' }, { key: 'table:app.other' }])
    await writeFile(fixture.schemaPath, schema + hinted)
    expect(generate('--migration-id', '20260101000001').exitCode).toBe(0)
    await writeFile(fixture.schemaPath, schema + target)
    expect(JSON.parse(generate('--dryrun').stdout).operations).toEqual([])
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('a rename can include column and TTL alters, but a rebuild needs a separate migration', async () => {
  const base = `${schema}const columns = [...fields.columns, { name: 'ts', type: 'DateTime' }]\n`
  const fixture = await createFixture(`${base}export const events = table({ ...fields, columns, name: 'events' })`)
  const generate = (...args: string[]) => runCli(['generate', '--config', fixture.configPath, '--json', ...args])
  const rename = (changes: string) => writeFile(fixture.schemaPath, `${base}
    export const archive = table({ ...fields, name: 'events_old', ${changes} })
    ${unrelated}
  `)
  const flags = ['--rename-table', 'app.events=app.events_old']
  try {
    const init = generate('--migration-id', '20260101000000')
    expect(init.exitCode, formatTestDiagnostic('init', init)).toBe(0)
    const { snapshotFile } = JSON.parse(init.stdout)
    const before = await readFile(snapshotFile, 'utf8')
    await rename("columns, renamedFrom: { name: 'events' }, partitionBy: 'toYYYYMM(ts)'")
    expect(generate().stderr).toContain('table rebuild')
    await rename("columns, engine: 'ReplacingMergeTree'")
    for (const name of ['events', 'events_old']) {
      const result = generate(...flags, '--table', name)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('table rebuild')
      expect(result.stderr).toContain('two migrations')
    }
    expect(await readFile(snapshotFile, 'utf8')).toBe(before)
    expect(await readdir(fixture.migrationsDir)).toHaveLength(1)
    const scoped = generate(...flags, '--table', 'other', '--dryrun')
    expect(JSON.parse(scoped.stdout).operations).toMatchObject([{ key: 'database:app' }, { key: 'table:app.other' }])
    await rename("columns: [...columns, { name: 'extra', type: 'UInt64' }], ttl: 'ts + INTERVAL 1 DAY'")
    const alters = generate(...flags, '--table', 'events', '--dryrun')
    expect(alters.exitCode, formatTestDiagnostic('rename with alters', alters)).toBe(0)
    expect(JSON.parse(alters.stdout).operations).toMatchObject([
      { type: 'create_database' },
      { type: 'alter_table_rename_table' },
      { sql: expect.stringContaining('ALTER TABLE app.events_old ADD COLUMN') },
      { sql: expect.stringContaining('ALTER TABLE app.events_old MODIFY TTL') },
    ])
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)
