import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test } from 'bun:test'

import { checksumSQL } from '../runtime/migration-store.js'
import { formatTestDiagnostic, quoteIdent, runCli, waitForColumn } from './e2e-testkit.js'
import {
  TIMEOUT_MS, createProject, createTable, dropProject, migrate, parseJson, waitForJournal, writeMigration,
} from './migrate-recovery-project.js'

test('migrate reports manual schema changes in preview and apply without changing the snapshot or journal contract', async () => {
  const project = await createProject('manual_sql')
  const { dir, configPath, cliEnv, database, executor, prefix, metaDir } = project
  const table = `${prefix}_events`
  const target = `${quoteIdent(database)}.${quoteIdent(table)}`
  const snapshot = Bun.file(join(metaDir, 'snapshot.json'))
  try {
    await createTable(executor, database, table)
    const generated = runCli(dir, ['generate', '--empty', '--config', configPath, '--migration-id', '20990101000000', '--json'], cliEnv)
    const { migrationFile } = parseJson<{ migrationFile: string }>(generated)
    const migration = '20990101000000_manual.sql'
    await appendFile(migrationFile, `INSERT INTO ${target} SELECT 1;\nALTER TABLE ${target} ADD COLUMN label String DEFAULT 'private-value';\n`)
    const checksum = checksumSQL(await Bun.file(migrationFile).text())
    const warning = {
      migration, statement: 2, operation: 'ADD COLUMN',
      message: expect.stringMatching(/may cause schema drift.*schema definitions and snapshot/),
    }
    const plan = migrate(project, ['--json'])
    expect(parseJson(plan)).toMatchObject({ mode: 'plan', pending: [migration], schemaWarnings: [warning] })
    expect(plan.stdout).not.toContain('private-value')
    const text = migrate(project, [])
    expect(text.exitCode, formatTestDiagnostic('text preview', text)).toBe(0)
    expect(text.stdout).toContain(`${migration}, statement 2 (ADD COLUMN)`)
    expect(text.stdout).toContain('Manual SQL may cause schema drift')
    expect(text.stdout).not.toContain('private-value')

    const applied = migrate(project, ['--apply', '--json'])
    expect(parseJson(applied)).toMatchObject({ mode: 'execute', applied: [{ name: migration, checksum }], schemaWarnings: [warning] })
    expect(applied.stdout).not.toContain('private-value')
    expect(applied.stderr).toContain(`${migration}, statement 2 (ADD COLUMN)`)
    expect(applied.stderr).not.toContain('private-value')
    await waitForColumn(executor, database, table, 'label')
    await waitForJournal(project, migration, (row) => row.completed === 1 && row.checksum === checksum)
    expect(await snapshot.exists()).toBe(false)
    expect(parseJson(migrate(project, ['--json']))).not.toHaveProperty('schemaWarnings')

    const alter = '20990101000001_alter.sql'
    await writeMigration(project, alter, `ALTER TABLE ${target} ADD COLUMN flag UInt8;`)
    const appliedText = migrate(project, ['--apply'])
    expect(appliedText.exitCode, formatTestDiagnostic('text apply', appliedText)).toBe(0)
    expect(appliedText.stdout).toContain(`${alter}, statement 1 (ADD COLUMN)`)
    await waitForJournal(project, alter, (row) => row.completed === 1)

    const drop = '20990101000002_drop.sql'
    await writeMigration(project, drop, `DROP TABLE ${target};`)
    const stub = '20990101000003_stub.sql'
    await writeMigration(project, stub, '-- TODO')
    const empty = migrate(project, ['--apply', '--json'])
    expect(empty.exitCode, formatTestDiagnostic('empty gate', empty)).toBe(1)
    expect(JSON.parse(empty.stdout)).toMatchObject({
      emptyMigrations: [stub],
      schemaWarnings: [{ migration: drop, statement: 1, operation: 'DROP TABLE' }],
    })
    await writeMigration(project, stub, 'SELECT 1;')
    const blocked = migrate(project, ['--apply', '--json'])
    expect(blocked.exitCode, formatTestDiagnostic('destructive gate', blocked)).toBe(3)
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      destructiveMigrations: [drop],
      schemaWarnings: [{ migration: drop, statement: 1, operation: 'DROP TABLE' }],
    })
  } finally {
    await dropProject(project, { views: [], tables: [table] })
  }
}, TIMEOUT_MS)

test('a partial JSON apply keeps one error document and reports schema warnings on stderr', async () => {
  const project = await createProject('partial_warning')
  const { database, executor, prefix } = project
  const table = `${prefix}_events`
  const target = `${quoteIdent(database)}.${quoteIdent(table)}`
  const migration = '20990101000000_partial.sql'
  try {
    await createTable(executor, database, table)
    await writeMigration(project, migration, [
      `ALTER TABLE ${target} ADD COLUMN a UInt8;`,
      `INSERT INTO ${quoteIdent(database)}.${quoteIdent(`${prefix}_missing`)} SELECT 1;`,
      `ALTER TABLE ${target} ADD COLUMN b UInt8;`,
    ].join('\n'))
    const result = migrate(project, ['--apply', '--json'])
    expect(result.exitCode, formatTestDiagnostic('partial apply', result)).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({
      command: 'migrate',
      ok: false,
      error: { message: expect.stringContaining('statement 2 of 3') },
    })
    expect(result.stderr.match(/Manual SQL may cause schema drift/g)).toHaveLength(1)
    expect(result.stderr).toContain(`${migration}, statement 1 (ADD COLUMN)`)
    expect(result.stderr).toContain(`${migration}, statement 3 (ADD COLUMN)`)
    await waitForColumn(executor, database, table, 'a')
  } finally {
    await dropProject(project, { views: [], tables: [table] })
  }
}, TIMEOUT_MS)
