import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listViewDetails } from '@chkit/clickhouse'
import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'

import {
  CORE_ENTRY,
  createLiveExecutor,
  createPrefix,
  dropDatabase,
  formatTestDiagnostic,
  quoteIdent,
  runCli,
  waitForView,
} from './e2e-testkit.js'

test('a generated recreation or query change keeps a source-only writer working through a definer MV', async () => {
  const database = createPrefix('view_security')
  const writerName = `${database}writer`
  const ownerName = `${database}view owner`
  const db = createLiveExecutor(LOCAL_STACK_ENV)
  const writer = createLiveExecutor({
    ...LOCAL_STACK_ENV,
    clickhouseUser: writerName,
    clickhousePassword: 'fixture-writer',
  })
  const dir = await mkdtemp(join(tmpdir(), 'chkit-view-security-'))
  const configPath = join(dir, 'clickhouse.config.ts')
  const schemaPath = join(dir, 'schema.ts')
  const writeSchema = (secured: boolean, expression: string) =>
    writeFile(schemaPath, `
import { materializedView, schema, table, view } from ${JSON.stringify(CORE_ENTRY)}
const database = ${JSON.stringify(database)}
const columns = [{ name: 'x', type: 'UInt32' }]
const raw = table({ database, name: 'raw', engine: 'MergeTree()', orderBy: ['x'], columns })
const target = table({ database, name: 'target', engine: 'MergeTree()', orderBy: ['x'], columns })
const feed = materializedView({
  database, name: 'feed', to: target, as: 'SELECT ${expression} AS x FROM ${database}.raw',
  ${secured ? "sqlSecurity: 'DEFINER', definer: 'CURRENT_USER'," : ''}
})
const ordinary = view({
  database, name: 'ordinary', as: 'SELECT x FROM ${database}.raw',
  definer: ${JSON.stringify(ownerName)}, comment: 'SQL SECURITY NONE',
})
export default schema(raw, target, feed, ordinary)
`)
  const cli = (command: string, ...flags: string[]): unknown => {
    const result = runCli(dir, [command, '--config', configPath, '--json', ...flags])
    expect(result.exitCode, formatTestDiagnostic(command, result)).toBe(0)
    return JSON.parse(result.stdout)
  }
  const readSecurity = async () => {
    const views = await listViewDetails(db, [database])
    return Object.fromEntries(views.map(({ name, sqlSecurity, definer }) => [name, { sqlSecurity, definer }]))
  }

  try {
    await db.command(`CREATE USER ${quoteIdent(writerName)} IDENTIFIED BY 'fixture-writer'`)
    await db.command(`CREATE USER ${quoteIdent(ownerName)}`)
    await writeFile(configPath, `export default ${JSON.stringify({
      schema: schemaPath,
      outDir: join(dir, 'chkit'),
      clickhouse: {
        url: LOCAL_STACK_ENV.clickhouseUrl,
        username: LOCAL_STACK_ENV.clickhouseUser,
        password: LOCAL_STACK_ENV.clickhousePassword,
        database,
      },
    })}`)
    await db.command(`CREATE DATABASE ${database}`)
    await writeSchema(false, 'x')
    cli('generate', '--name', 'initial')
    cli('migrate', '--execute')
    await waitForView(db, database, 'feed')
    expect(await readSecurity()).toEqual({
      feed: { sqlSecurity: undefined, definer: undefined },
      ordinary: { sqlSecurity: 'DEFINER', definer: ownerName },
    })
    await db.command(`GRANT INSERT ON ${database}.raw TO ${quoteIdent(writerName)}`)
    await expect(writer.command(`INSERT INTO ${database}.target VALUES (99)`)).rejects.toThrow(/ACCESS_DENIED|Not enough privileges/i)

    await writeSchema(true, 'x')
    expect(cli('generate', '--name', 'secure_feed')).toMatchObject({ operationCount: 2 })
    cli('migrate', '--execute')
    await waitForView(db, database, 'feed')
    await writer.command(`INSERT INTO ${database}.raw VALUES (1)`)
    expect(cli('drift')).toMatchObject({ drifted: false, objectDrift: [] })
    expect(cli('generate', '--dryrun')).toMatchObject({ operationCount: 0 })

    await writeSchema(true, 'x + 1')
    // MODIFY QUERY keeps the view's definer.
    expect(cli('generate', '--name', 'change_query')).toMatchObject({ operationCount: 1 })
    cli('migrate', '--execute')
    await waitForView(db, database, 'feed')
    expect((await readSecurity()).feed).toEqual({ sqlSecurity: 'DEFINER', definer: 'default' })
    await writer.command(`INSERT INTO ${database}.raw VALUES (2)`)
    expect(await db.query(`SELECT x FROM ${database}.target ORDER BY x`)).toEqual([{ x: 1 }, { x: 3 }])

    await db.command(`ALTER TABLE ${database}.feed MODIFY SQL SECURITY NONE`)
    await db.command(`ALTER TABLE ${database}.ordinary MODIFY SQL SECURITY DEFINER DEFINER = CURRENT_USER`)
    expect(cli('drift')).toMatchObject({
      drifted: true,
      objectDrift: expect.arrayContaining([
        { code: 'sql_security_mismatch', object: `${database}.feed`, expected: 'DEFINER', actual: 'NONE' },
        { code: 'definer_mismatch', object: `${database}.ordinary`, expected: ownerName, actual: 'default' },
      ]),
    })
  } finally {
    await writer.close()
    await dropDatabase(db, database)
    await db.command(`DROP USER IF EXISTS ${quoteIdent(writerName)}, ${quoteIdent(ownerName)}`)
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)
