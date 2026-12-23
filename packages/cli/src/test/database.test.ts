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
export const events`).replace('database: app,', "database: archive, renamedFrom: { database: app, name: 'events' },")
    await writeFile(fixture.schemaPath, renamed)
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
