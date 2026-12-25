import { expect, test } from 'bun:test'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'
import { createJournalTableName, createLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic } from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'
import { CORE_ENTRY, createFixture, runCli } from './testkit.test'

test('stored expressions and dictionary query survive CREATE, pull and a real one-space edit', async () => {
  const database = createPrefix('stored_expr')
  const journal = createJournalTableName('stored_expr')
  const db = createLiveExecutor(LOCAL_STACK_ENV)
  const fixture = await createFixture()
  const core = JSON.stringify(join(import.meta.dir, '../../../core/dist/index.js'))
  const cli = (...args: string[]) => {
    const result = spawnWithTimeout(['node', join(import.meta.dir, '../../dist/bin/chkit.js'), ...args, '--json'],
      { cwd: fixture.dir, env: { CHKIT_JOURNAL_TABLE: journal } })
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(0)
    return JSON.parse(result.stdout)
  }
  const write = (value: string) => {
    const source = `CLICKHOUSE(QUERY 'SELECT toUInt64(1) AS id, \\'${value}\\' AS label')`
    return writeFile(fixture.schemaPath, `
      import { dictionary, table } from ${core}
      export const events = table({
        database: '${database}', name: 'events', engine: 'MergeTree()', orderBy: ['id'],
        columns: [{ name: 'id', type: 'UInt64' }, { name: 's', type: 'String' }],
        constraints: [
          { name: 'ck', check: "s != '${value}'" },
          { name: 'listed', check: 'id IN [1, 2]' },
        ],
        indexes: [{ name: 'ik', expression: "s = '${value}'", type: 'minmax', granularity: 1 }],
        projections: [
          { name: 'p', query: "SELECT id, s, s = '${value}' AS matched ORDER BY id" },
          { name: 'array_key', index: '[id, 1][1]', type: 'basic' },
        ],
      })
      export const labels = dictionary({
        database: '${database}', name: 'labels', primaryKey: ['id'], layout: 'HASHED()', lifetime: '0',
        attributes: [{ name: 'id', type: 'UInt64' }, { name: 'label', type: 'String' }],
        source: ${JSON.stringify(source)},
      })
    `)
  }
  const insert = (s: string) => db.command(`INSERT INTO ${database}.events VALUES (1, '${s}')`)
  try {
    const { clickhouseUrl: url, clickhouseUser: username, clickhousePassword: password } = LOCAL_STACK_ENV
    await writeFile(fixture.configPath, `export default ${JSON.stringify({
      schema: fixture.schemaPath, clickhouse: { url, username, password, database: 'default' },
    })}`)
    await write('A  B')
    const { migrationFile } = cli('generate')
    const sql = await readFile(migrationFile, 'utf8')
    expect(sql.match(/A  B/g)).toHaveLength(4)
    cli('migrate', '--apply')
    await insert('A B')
    await expect(insert('A  B')).rejects.toThrow(/constraint/i)
    expect(cli('check', '--strict').drifted).toBe(false)

    const pulled = join(fixture.dir, 'from-server.ts')
    cli('pull', '--database', database, '--out-file', pulled)
    const source = await readFile(pulled, 'utf8')
    expect(source.match(/A  B/g)).toHaveLength(4)
    await writeFile(fixture.schemaPath, source.replace("'@chkit/core'", core))
    expect(cli('generate', '--dryrun').operationCount).toBe(0)

    await write('A B')
    expect(cli('generate').operationCount).toBe(7)
    const drift = cli('drift')
    expect(drift.tableDrift[0].reasonCodes.sort()).toEqual(['constraint_mismatch', 'index_mismatch', 'projection_mismatch'])
    expect(drift.objectDrift).toContainEqual(expect.objectContaining({ code: 'source_mismatch' }))
    cli('migrate', '--apply')
    await insert('A  B')
    await expect(insert('A B')).rejects.toThrow(/constraint/i)
    expect(cli('check', '--strict').drifted).toBe(false)
    expect(cli('generate').migrationFile).toBeNull()
    expect(await readFile(migrationFile, 'utf8')).toBe(sql)
  } finally {
    await dropDatabase(db, database)
    await db.command(`DROP TABLE IF EXISTS ${journal}`)
    await db.close()
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 120_000)

test('legacy constraints, sources and layouts stop before writing and keep dictionary values private', async () => {
  const schema = (label: string, rename?: 'schema' | 'flag') => {
    const identity = (name: string) => rename
      ? `database: 'other', name: 'archive_${name}', ${rename === 'schema' ? `renamedFrom: { database: 'app', name: '${name}' },` : ''}`
      : `database: 'app', name: '${name}',`
    return `
    import { dictionary, table } from '${CORE_ENTRY}'
    export const events = table({
      ${identity('t')} engine: 'MergeTree()', orderBy: ['s'], columns: [{ name: 's', type: 'String' }],
      constraints: [{ name: 'ck', check: "s != '${label}'" }],
    })
    export const labels = dictionary({
      ${identity('d')} attributes: [{ name: 'id', type: 'UInt64' }], primaryKey: ['id'], lifetime: '0',
      layout: "SSD_CACHE(PATH 'private-layout ${label}')",
      source: "CLICKHOUSE(QUERY 'private-query ${label}' PASSWORD 'synthetic-secret')",
    })`
  }
  const fixture = await createFixture(schema('A B'))
  const args = ['--config', fixture.configPath]
  try {
    const initial = runCli(['generate', ...args, '--json'])
    expect(initial.exitCode, formatTestDiagnostic('generate', initial)).toBe(0)
    const { snapshotFile } = JSON.parse(initial.stdout)
    const snapshot = await readFile(snapshotFile, 'utf8')
    const files = await readdir(fixture.migrationsDir)
    for (const rename of [undefined, 'schema', 'flag'] as const) {
      await writeFile(fixture.schemaPath, schema('A  B', rename))
      const mappings = rename === 'flag'
        ? ['--rename-table', 'app.t=other.archive_t', '--rename-dictionary', 'app.d=other.archive_d'] : []
      const commands = [['generate', '--dryrun', ...mappings], ['generate', ...mappings]]
      if (!mappings.length) commands.push(['snapshot', 'rebuild'])
      for (const command of commands) {
        for (const flags of [[], ['--json']]) {
          const result = runCli([...command, ...args, ...flags])
          expect(result.exitCode, formatTestDiagnostic(command.join(' '), result)).toBe(1)
          const text = result.stdout + result.stderr
          expect(text).not.toMatch(/private-query|private-layout|synthetic-secret|PASSWORD/)
          expect(text).toContain(rename ? 'other.archive_d' : 'app.d')
          expect(text).toContain(rename ? 'other.archive_t' : 'app.t')
          expect(text).toContain('SOURCE')
          expect(text).toContain('LAYOUT')
          expect(text).toContain('ck')
          if (flags.length) {
            expect(JSON.parse(result.stdout).issues.map((issue: { code: string }) => issue.code).sort())
              .toEqual(['ambiguous_constraint_whitespace', 'ambiguous_dictionary_layout_whitespace', 'ambiguous_dictionary_source_whitespace'])
          }
        }
      }
    }
    expect(await readFile(snapshotFile, 'utf8')).toBe(snapshot)
    expect(await readdir(fixture.migrationsDir)).toEqual(files)
    await writeFile(fixture.schemaPath, schema('A  B') + `
      export const extra = table({ database: 'app', name: 'extra', engine: 'MergeTree()', orderBy: ['s'],
        columns: [{name: 's', type: 'String'}] })
    `)
    const scoped = runCli(['generate', '--table', 'app.extra', ...args, '--json'])
    expect(scoped.exitCode, formatTestDiagnostic('scoped generation', scoped)).toBe(0)
    const migration = await readFile(JSON.parse(scoped.stdout).migrationFile, 'utf8')
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS app.extra')
    expect(migration).not.toMatch(/CONSTRAINT|SOURCE/)
    expect(await readFile(snapshotFile, 'utf8')).not.toContain('A  B')
    expect(runCli(['generate', '--dryrun', ...args]).exitCode).toBe(1)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 60_000)

test('redacted SOURCE does not block a pull and warns only when the dictionary is written', async () => {
  const fixture = await createFixture()
  const write = (space: string, path = 'A B', lifetime = '0', password = '[HIDDEN]') => {
    return writeSource(`CLICKHOUSE(PASSWORD '${password}' QUERY 'SELECT${space}private_marker')`, path, lifetime)
  }
  const writeSource = (source: string, path: string, lifetime: string) => {
    return writeFile(fixture.schemaPath, `
      import { dictionary } from '${CORE_ENTRY}'
      export const labels = dictionary({
        database: 'app', name: 'labels', attributes: [{ name: 'id', type: 'UInt64' }], primaryKey: ['id'],
        layout: "SSD_CACHE(PATH 'private_marker/${path}')", source: ${JSON.stringify(source)}, lifetime: '${lifetime}',
      })`)
  }
  const cli = (args: string[], status = 0) => {
    const result = runCli([...args, '--config', fixture.configPath, '--json'])
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(status)
    const payload = JSON.parse(result.stdout)
    expect(JSON.stringify([payload.warnings, payload.issues])).not.toMatch(/private_marker|synthetic-secret|SELECT|\[HIDDEN\]/)
    return payload
  }
  const preview = ['generate', '--dryrun']
  try {
    await write(' ')
    expect(cli(['generate']).warnings).toEqual([expect.stringContaining('redacted SOURCE placeholder')])
    await write('\n')
    expect(cli(preview)).toMatchObject({ operationCount: 0, warnings: [] })
    await write('\n', 'A  B')
    expect(cli(['snapshot', 'rebuild'], 1).issues).toMatchObject([{ code: 'ambiguous_dictionary_layout_whitespace' }])
    await write('\n', 'A B', '0', 'synthetic-secret')
    expect(cli(preview, 1).issues).toMatchObject([
      { code: 'ambiguous_dictionary_source_whitespace', message: expect.stringContaining('line breaks') },
    ])
    await write('\n')
    expect(cli(['snapshot', 'rebuild']).written).toBe(true)
    await write('\n', 'A B', '120')
    expect(cli(preview)).toMatchObject({
      operations: [{ type: 'create_dictionary', risk: 'caution' }],
      warnings: [expect.stringContaining('redacted SOURCE placeholder')],
    })
    for (const source of [
      "HTTP(URL '[HIDDEN]' FORMAT 'TSV')",
      "MONGODB(URI 'mongodb://[HIDDEN]@private_marker/db')",
      "HTTP(URL 'private_marker' HEADERS ('[HIDDEN]'))",
      "HTTP(URL 'private_marker' HEADERS(HEADER(NAME 'key' VALUE '[HIDDEN]')))",
    ]) {
      await writeSource(source, 'A B', '60')
      expect(cli(preview).warnings).toEqual([expect.stringContaining('redacted SOURCE placeholder')])
    }
    await writeSource("HTTP(URL 'private_marker' FORMAT 'TSV')", '[HIDDEN]', '60')
    expect(cli(preview).warnings).toEqual([])
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 60_000)
