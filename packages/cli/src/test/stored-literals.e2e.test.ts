import { expect, test } from 'bun:test'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { createFixture } from './drift-fixture.js'
import {
  CORE_ENTRY, createJournalTableName, createLiveExecutor, createPrefix, dropDatabase,
  formatTestDiagnostic, getLiveEnv, waitForRows, waitForTable, waitForView,
} from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'

test('TTL and view literals survive generation, migration and pull, including adoption of an old snapshot', async () => {
  const database = `${createPrefix('literals')}db`
  const live = getLiveEnv()
  const db = createLiveExecutor(live)
  const fixture = await createFixture({ database: live.clickhouseDatabase, usersTableName: 'events' })
  const journal = createJournalTableName('literals')
  const cli = join(import.meta.dir, '../../dist/bin/chkit.js')
  function run(args: string[], code = 0) {
    const result = spawnWithTimeout(['node', cli, ...args, '--config', fixture.configPath, '--json'],
      { cwd: fixture.dir, env: { CHKIT_JOURNAL_TABLE: journal } })
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(code)
    return JSON.parse(result.stdout)
  }
  const write = (literal: string, days = 1) => writeFile(fixture.schemaPath, `
    import { table, view, sql } from '${CORE_ENTRY}'
    const base = { database: '${database}', engine: 'MergeTree', orderBy: ['ts'],
      columns: [{name: 'ts', type: 'DateTime'}, {name: 'label', type: 'String'}] }
    export const events = table({ ...base, name: 'events', ttl: "ts + INTERVAL 1 DAY DELETE WHERE label = 'A  B'" })
    export const legacy = table({ ...base, name: 'legacy', ttl: "ts + INTERVAL ${days} DAY DELETE WHERE label = " + ${literal} })
    export const rules = table({ ...base, name: 'rules',
      ttl: "ts + INTERVAL 1 DAY DELETE WHERE label = 'A  B', ts + INTERVAL 2 DAY DELETE WHERE label = 'x'" })
    export const labels = view({ database: '${database}', name: 'labels',
      as: "SELECT 'A  B' AS s, $$A  B$$ AS h, $tag$A\\tB$tag$ AS t, ‘a;--  b’ AS “two  words”" })
  `)
  async function checkRows(table: string) {
    const target = `${database}.${table}`
    await db.command(`INSERT INTO ${target} VALUES ('2020-01-01 00:00:00', 'A B'), ('2020-01-01 00:00:00', 'A  B')`)
    await db.command(`ALTER TABLE ${target} MATERIALIZE TTL`)
    await waitForRows<{ value: string }>(db, `SELECT hex(label) AS value FROM ${target}`,
      rows => rows.length === 1 && rows[0]?.value === '412042', 'only the one-space row survives')
  }
  try {
    await write(`"'A B'"`)
    const { migrationFile, snapshotFile } = run(['generate'])
    const history = await readFile(migrationFile, 'utf8')
    const snapshot = await readFile(snapshotFile, 'utf8')
    const applied = run(['migrate', '--apply']).applied[0]
    await waitForTable(db, database, 'events')
    await waitForTable(db, database, 'legacy')
    await waitForTable(db, database, 'rules')
    await waitForView(db, database, 'labels')
    await checkRows('events')
    expect(await db.query(`SELECT hex(s) AS s, hex(h) AS h, hex(t) AS t, hex(\`two  words\`) AS u FROM ${database}.labels`))
      .toEqual([{ s: '41202042', h: '41202042', t: '410942', u: '613B2D2D202062' }])
    expect(run(['drift']).drifted).toBe(false)

    await write(`"'A  B'"`)
    expect(run(['generate', '--dryrun'], 1).issues[0].code).toBe('ambiguous_ttl_whitespace')
    await write(`"'A  B'"`, 7)
    expect(run(['generate', '--dryrun', '--table', 'events']).operationCount).toBe(0)
    for (const args of [['generate', '--dryrun'], ['generate', '--table', 'legacy'], ['generate'], ['snapshot', 'rebuild']]) {
      const issue = run(args, 1).issues[0]
      expect(issue.code).toBe('ambiguous_ttl_whitespace')
      expect(issue.message).toContain("'A B'")
      expect(issue.message).toContain("'A  B'")
      expect(issue.message).toContain('INTERVAL 7 DAY')
      expect(issue.message).toContain('.sql')
    }
    expect(await readFile(snapshotFile, 'utf8')).toBe(snapshot)
    expect(await readdir(dirname(migrationFile))).toEqual([applied.name])
    await write(`"'A B'"`)
    expect(run(['generate', '--dryrun']).operationCount).toBe(0)
    expect(run(['generate', '--table', 'legacy']).migrationFile).toBeNull()
    // biome-ignore lint/suspicious/noTemplateCurlyInString: schema source
    await write("sql`${'A  B'}`.sql")
    expect(run(['generate', '--dryrun']).operations).toMatchObject([{ type: 'alter_table_modify_ttl' }])
    run(['generate', '--table', 'legacy'])
    run(['migrate', '--apply'])
    await checkRows('legacy')
    expect(run(['generate', '--dryrun', '--table', 'legacy']).operationCount).toBe(0)
    expect(run(['generate'])).toMatchObject({ migrationFile: null, warnings: [] })
    expect(run(['snapshot', 'rebuild']).written).toBe(false)
    expect(run(['check', '--strict']).drifted).toBe(false)
    expect(await readFile(migrationFile, 'utf8')).toBe(history)
    expect(await db.query(`SELECT checksum FROM ${journal} FINAL WHERE name = '${applied.name}'`))
      .toEqual([{ checksum: applied.checksum }])

    const pulled = join(fixture.dir, 'pulled.ts')
    run(['pull', '--database', database, '--out-file', pulled])
    await writeFile(fixture.schemaPath, (await readFile(pulled, 'utf8')).replace("'@chkit/core'", JSON.stringify(CORE_ENTRY)))
    run(['snapshot', 'rebuild'])
    expect(run(['generate', '--dryrun']).operationCount).toBe(0)
    expect(run(['drift']).drifted).toBe(false)
  } finally {
    await dropDatabase(db, database)
    await db.command(`DROP TABLE IF EXISTS ${journal}`)
    await db.close()
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 240_000)
