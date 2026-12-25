import { expect, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { CORE_ENTRY, createFixture, runCli } from './testkit.test'
import { formatTestDiagnostic } from './e2e-testkit.js'

const schema = `import { database, table } from '${CORE_ENTRY}'
export const app = database({ name: 'app', engine: 'Atomic' })
export const empty = database({ name: 'empty' })
export const events = table({
  database: app, name: 'events', engine: 'Memory', columns: [{ name: 'id', type: 'UInt64' }],
})`

test('offline scopes track only selected databases and acknowledge removal once without SQL', async () => {
  const fixture = await createFixture(schema)
  function generate(...args: string[]) {
    const result = runCli(['generate', '--config', fixture.configPath, '--json', ...args])
    expect(result.exitCode, formatTestDiagnostic('generate', result)).toBe(0)
    return JSON.parse(result.stdout)
  }
  try {
    const first = generate('--table', 'app.events', '--migration-id', '20260101000000')
    expect(first.operationCount).toBe(2)
    expect(await readFile(first.migrationFile, 'utf8')).toContain('CREATE DATABASE IF NOT EXISTS app ENGINE = Atomic;')
    expect(generate('--dryrun').operations.map((op: { key: string }) => op.key)).toEqual(['database:empty'])
    generate('--migration-id', '20260101000001')
    await writeFile(fixture.schemaPath, schema.replace('export const app', 'const app').replace('export const empty', 'const empty'))
    const removed = generate('--table', 'events')
    expect(removed.migrationFile).toBeNull()
    expect(removed.warnings).toEqual([expect.stringContaining('database app')])
    expect(generate('--table', 'events').warnings).toEqual([])
    expect(generate().warnings).toEqual([expect.stringContaining('database empty')])
    expect(generate().warnings).toEqual([])
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('a cross-database rename creates the declared destination with its engine first', async () => {
  const fixture = await createFixture(schema)
  const args = ['generate', '--config', fixture.configPath, '--json']
  try {
    const initial = runCli(args)
    expect(initial.exitCode, formatTestDiagnostic('initial generate', initial)).toBe(0)
    const renamed = schema.replace('export const events', `export const archive = database({ name: 'archive', engine: 'Atomic' })
export const all = database({ name: 'all', engine: 'Overlay(archive)' })
export const events`).replace('database: app,', "database: archive, renamedFrom: { database: app, name: 'events' },")
    await writeFile(fixture.schemaPath, renamed)
    const full = runCli([...args, '--dryrun'])
    expect(full.exitCode, formatTestDiagnostic('full rename preview', full)).toBe(0)
    expect(JSON.parse(full.stdout).operations.slice(0, 2).map((op: { key: string }) => op.key))
      .toEqual(['database:archive', 'database:all'])
    const preview = runCli([...args, '--dryrun', '--table', 'app.events'])
    expect(preview.exitCode, formatTestDiagnostic('rename preview', preview)).toBe(0)
    expect(JSON.parse(preview.stdout).operations.map((op: { sql: string }) => op.sql)).toEqual([
      'CREATE DATABASE IF NOT EXISTS archive ENGINE = Atomic;',
      'RENAME TABLE IF EXISTS app.events TO archive.events;',
    ])
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('first explicit engine on an implicit database warns once without rewriting history', async () => {
  const fixture = await createFixture(schema.replace('export const app', 'const app'))
  const args = ['generate', '--config', fixture.configPath, '--json']
  try {
    const initial = runCli(args)
    expect(initial.exitCode, formatTestDiagnostic('implicit database', initial)).toBe(0)
    await writeFile(fixture.schemaPath, schema)
    const adoption = runCli(args)
    expect(adoption.exitCode, formatTestDiagnostic('declare engine', adoption)).toBe(0)
    expect(JSON.parse(adoption.stdout)).toMatchObject({
      migrationFile: null,
      warnings: [expect.stringContaining('Database app already exists in the snapshot')],
    })
    expect(JSON.parse(runCli(args).stdout).warnings).toEqual([])
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('offline generation rejects Replicated databases with ON CLUSTER before writing SQL', async () => {
  const fixture = await createFixture(schema.replace("'Atomic'", `"Replicated('/path', '{shard}', '{replica}')"`))
  try {
    const config = await readFile(fixture.configPath, 'utf8')
    await writeFile(fixture.configPath, config.replace('export default {', "export default { clickhouse: { url: 'http://127.0.0.1:1', cluster: 'cluster' },"))
    const result = runCli(['generate', '--config', fixture.configPath, '--json'])
    expect(result.exitCode, formatTestDiagnostic('Replicated with cluster', result)).toBe(1)
    expect(result.stdout).toContain('rejects ON CLUSTER')
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('scoped generation warns for both a removed database and an edited initial SELECT', async () => {
  const initial = schema.replace("engine: 'Memory'", "engine: 'Memory', as: 'SELECT 1 AS id'")
  const fixture = await createFixture(initial)
  const args = ['generate', '--config', fixture.configPath, '--json', '--table', 'app.events']
  try {
    const first = runCli(args)
    expect(first.exitCode, formatTestDiagnostic('initial load', first)).toBe(0)
    await writeFile(fixture.schemaPath, initial.replace('export const app', 'const app').replace('SELECT 1', 'SELECT 2'))
    const changed = runCli(args)
    expect(changed.exitCode, formatTestDiagnostic('edited load', changed)).toBe(0)
    expect(JSON.parse(changed.stdout)).toMatchObject({
      migrationFile: null,
      warnings: [expect.stringContaining('database app'), expect.stringContaining('initial SELECT changed')],
    })
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30000)

test('offline generation warns about inline database credentials without repeating the secret', async () => {
  const fixture = await createFixture(`import { database } from '${CORE_ENTRY}'
    export const pg = database({ name: 'pg', engine: "PostgreSQL('host', 'app', 'svc', 'test,secret')" })
    export const my = database({ name: 'my', engine: "MySQL(collection, password = 'test,secret')" })
    export const safe = database({ name: 'safe', engine: 'PostgreSQL(collection)' })
    export const bucket = database({ name: 'bucket', engine: "S3('https://example.invalid', 'key', 'test,secret')" })
    export const override = database({ name: 'override', engine: "S3(collection, secret_access_key = 'test,secret')" })
    export const named = database({ name: 'named', engine: 'S3(collection)' })
    export const proxy = database({ name: 'proxy', engine: "Remote('host', 'app', 'svc', 'test,secret')" })
    export const secure = database({ name: 'secure', engine: "RemoteSecure('host', 'app', 'svc', 'test,secret')" })
    export const publicDb = database({ name: 'public_db', engine: "Remote('host', 'app', 'svc')" })
    export const backup = database({ name: 'backup', engine: "Backup('app', S3('https://example.invalid', 'key', 'test,secret'))" })
    export const backupNamed = database({ name: 'backup_named', engine: "Backup('app', S3(collection, 'path'))" })
    export const backupDisk = database({ name: 'backup_disk', engine: "Backup('app', Disk('backups', 'path'))" })
    export const backupUnsigned = database({ name: 'backup_unsigned', engine: "Backup('app', S3('https://example.invalid', NOSIGN))" })
    export const unsigned = database({ name: 'unsigned', engine: "S3('https://example.invalid', NOSIGN)" })`)
  try {
    const args = ['generate', '--config', fixture.configPath, '--json']
    const result = runCli(args)
    expect(result.exitCode, formatTestDiagnostic('generate', result)).toBe(0)
    const { warnings } = JSON.parse(result.stdout)
    expect(warnings).toHaveLength(7)
    for (const name of ['pg', 'my', 'bucket', 'override', 'proxy', 'secure', 'backup']) {
      expect(warnings).toContainEqual(expect.stringContaining(`Database ${name} contains inline credentials`))
    }
    expect(warnings.join(' ')).toContain('named collection')
    expect(warnings.join(' ')).not.toContain('test,secret')
    expect(JSON.parse(runCli(args).stdout).warnings).toEqual([])
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})
