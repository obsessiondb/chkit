import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'
import {
  CORE_ENTRY,
  createLiveExecutor,
  createPrefix,
  dropDatabase,
  formatTestDiagnostic,
  runCli,
  waitForView,
} from './e2e-testkit.js'

test('a composed view survives generate, migrate and a read from ClickHouse', async () => {
  const database = createPrefix('sql_tag')
  const db = createLiveExecutor(LOCAL_STACK_ENV)
  const dir = await mkdtemp(join(tmpdir(), 'chkit-sql-tag-'))
  const value = " ☃  O'Reilly\\'; -- /* */\n\t\r\0\u00a0\\x20 "
  const alias = 'two  spaces\\`; --'
  const cli = (command: string, ...flags: string[]) => {
    const result = runCli(dir, [command, '--json', ...flags])
    expect(result.exitCode, formatTestDiagnostic(command, result)).toBe(0)
    return JSON.parse(result.stdout)
  }

  try {
    await db.command(`CREATE DATABASE ${database}`)
    await writeFile(join(dir, 'clickhouse.config.ts'), `export default ${JSON.stringify({
      schema: join(dir, 'schema.ts'),
      outDir: join(dir, 'chkit'),
      clickhouse: {
        url: LOCAL_STACK_ENV.clickhouseUrl,
        username: LOCAL_STACK_ENV.clickhouseUser,
        password: LOCAL_STACK_ENV.clickhousePassword,
        database,
      },
    })}`)
    await writeFile(join(dir, 'schema.ts'), `
import { sql, view } from ${JSON.stringify(CORE_ENTRY)}
const value = ${JSON.stringify(value)}
const alias = ${JSON.stringify(alias)}
const projection = sql\`\${value} AS \${sql.id(alias)}\`
export const report = view({
  database: '${database}', name: 'report', as: sql\`SELECT \${projection}\`,
})
`)
    cli('generate', '--name', 'initial')
    cli('migrate', '--execute')
    await waitForView(db, database, 'report')
    expect(await db.query(`SELECT * FROM ${database}.report`)).toEqual([{ [alias]: value }])
    expect(cli('generate', '--dryrun')).toMatchObject({ operationCount: 0 })
    expect(cli('drift')).toMatchObject({ drifted: false, objectDrift: [] })
  } finally {
    await dropDatabase(db, database)
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)
