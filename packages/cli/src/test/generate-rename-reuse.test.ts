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
    expect(JSON.parse(generate('--dryrun').stdout).operations).toEqual([])
    const explicit = generate('--rename-table', 'app.events=app.events_old')
    expect(explicit.exitCode).toBe(1)
    expect(explicit.stderr).toContain('already exists')
    await writeFile(fixture.schemaPath, schema + target)
    const collision = generate()
    expect(collision.exitCode).toBe(1)
    expect(collision.stderr).toContain('app.events_old already exists')
    expect(collision.stderr).toEqual(explicit.stderr)
    expect(collision.stderr).toContain('Keep both objects in the schema and verify that app.events is the intended source')
    expect(collision.stderr).toContain('Choose an unused destination or move app.events_old first in a separate, reviewed migration')
    expect(collision.stderr).toContain('Remove the hint only if you confirm it is stale')
    expect(collision.stderr).not.toMatch(/\bdrop\b/i)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('a new schema hint cannot rename onto an existing table even if both names remain', async () => {
  const target = "export const archive = table({ ...fields, name: 'events_old' })"
  const fixture = await createFixture([schema, original, target].join('\n'))
  const generate = () => runCli(['generate', '--config', fixture.configPath, '--json'])
  try {
    const init = generate()
    expect(init.exitCode, formatTestDiagnostic('init', init)).toBe(0)
    const { snapshotFile } = JSON.parse(init.stdout)
    const before = await readFile(snapshotFile, 'utf8')
    await writeFile(fixture.schemaPath, [schema,
      "export const archive = table({ ...fields, name: 'events_old', renamedFrom: { name: 'events' } })",
      "export const events = table({ ...fields, name: 'events', as: 'SELECT 42 AS id' })",
    ].join('\n'))
    const collision = generate()
    expect(collision.exitCode).toBe(1)
    expect(collision.stderr).toContain('app.events_old already exists')
    expect(await readFile(snapshotFile, 'utf8')).toBe(before)
    expect(await readdir(fixture.migrationsDir)).toHaveLength(1)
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

test.each(['create', 'drop'])('keeps a dependent view %s ordered around an unscoped table rename', async (action) => {
  const alias = (name: string, source: string) => `import { view } from '${CORE_ENTRY}'
    export const alias = view({ database: 'app', name: '${name}', as: 'SELECT id FROM app.${source}' })`
  const fixture = await createFixture([schema, original, action === 'drop' ? alias('events_raw', 'events') : ''].join('\n'))
  const generate = (...args: string[]) => runCli(['generate', '--config', fixture.configPath, '--json', ...args])
  try {
    const init = generate()
    expect(init.exitCode, formatTestDiagnostic('init', init)).toBe(0)
    const { snapshotFile } = JSON.parse(init.stdout)
    const before = await readFile(snapshotFile, 'utf8')
    await writeFile(fixture.schemaPath, [
      schema,
      "export const raw = table({ ...fields, name: 'events_raw', renamedFrom: { name: 'events' } })",
      action === 'create' ? alias('events', 'events_raw') : '',
    ].join('\n'))
    for (const name of ['events', 'events_raw']) {
      const result = generate('--table', name)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('without --table')
    }
    expect(await readFile(snapshotFile, 'utf8')).toBe(before)
    expect(await readdir(fixture.migrationsDir)).toHaveLength(1)
    const plan = generate('--dryrun')
    expect(plan.exitCode, formatTestDiagnostic('view and rename', plan)).toBe(0)
    const rename = { type: 'alter_table_rename_table' }
    expect(JSON.parse(plan.stdout).operations).toMatchObject(action === 'create'
      ? [{ type: 'create_database' }, rename, { type: 'create_view' }]
      : [{ type: 'drop_view' }, rename])
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('a retained source needs --drop-retained with the rename mapping', async () => {
  const fixture = await createFixture(schema + original)
  const generate = (...args: string[]) => runCli(['generate', '--config', fixture.configPath, '--json', ...args])
  try {
    expect(generate('--migration-id', '20260101000000').exitCode).toBe(0)
    const changed = "export const events = table({ ...fields, name: 'events', partitionBy: 'id % 2' })"
    await writeFile(fixture.schemaPath, schema + changed)
    const cutover = generate('--migration-id', '20260101000001', '--cutover', 'app.events=id')
    expect(cutover.exitCode, formatTestDiagnostic('cutover', cutover)).toBe(0)
    await writeFile(fixture.schemaPath, [schema, changed,
      "export const archive = table({ ...fields, name: 'events_archive', renamedFrom: { name: 'events_previous' } })",
    ].join('\n'))
    const retained = generate()
    expect(retained.exitCode).toBe(1)
    expect(retained.stderr).toContain('--drop-retained app.events_previous')
    const plan = generate('--dryrun', '--drop-retained', 'app.events_previous')
    expect(plan.exitCode, formatTestDiagnostic('rename retained', plan)).toBe(0)
    expect(JSON.parse(plan.stdout).operations).toMatchObject([
      { sql: 'RENAME TABLE IF EXISTS app.events_previous TO app.events_archive;' },
    ])
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('a rename recreates a materialized view whose query follows it, and leaves another changing in place', async () => {
  const definitions = (name: string, column: string, hint: boolean) => {
    const from = (old: string) => (hint ? `renamedFrom: ${old},` : '')
    const mv = (view: string, as: string) =>
      `materializedView({ database: 'app', name: '${view}', to: { database: 'app', name: 'sink' }, as: "${as}" })`
    return `${schema.replace('table, dictionary', 'table, dictionary, materializedView, schema')}
export default schema(
  table({ ...fields, name: 'events' }), table({ ...fields, name: 'sink' }),
  table({ ...fields, name: '${name}_table', ${from("{ name: 'old_table' }")} }),
  dictionary({ ...lookup, name: '${name}_dict', ${from("{ name: 'old_dict' }")} }),
  table({ ...fields, name: 'wide', columns: [...fields.columns, { name: '${column}', type: 'String', ${from("'old_column'")} }] }),
  ${mv('by_table', `SELECT id FROM app.events WHERE id IN app.${name}_table`)},
  ${mv('by_dict', `SELECT id FROM app.events WHERE dictHas('app.${name}_dict', id)`)},
  ${mv('by_column', `SELECT id FROM app.wide WHERE ${column} != ''`)},
  ${mv('unrelated', `SELECT id FROM app.events WHERE id > ${hint ? 1 : 0}`)},
)`
  }
  const fixture = await createFixture(definitions('old', 'old_column', false))
  const generate = (...args: string[]) => runCli(['generate', '--config', fixture.configPath, '--json', ...args])
  try {
    const init = generate()
    expect(init.exitCode, formatTestDiagnostic('init', init)).toBe(0)
    await writeFile(fixture.schemaPath, definitions('new', 'new_column', true))
    const plan = generate('--dryrun')
    expect(plan.exitCode, formatTestDiagnostic('rename', plan)).toBe(0)
    const views = JSON.parse(plan.stdout).operations
      .filter((op: { key: string }) => op.key.startsWith('materialized_view:'))
      .map((op: { type: string; key: string }) => `${op.type} ${op.key.replace('materialized_view:app.', '')}`)
    expect(views.sort()).toEqual([
      'alter_materialized_view_modify_query unrelated:query',
      'create_materialized_view by_column',
      'create_materialized_view by_dict',
      'create_materialized_view by_table',
      'drop_materialized_view by_column',
      'drop_materialized_view by_dict',
      'drop_materialized_view by_table',
    ])
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)
