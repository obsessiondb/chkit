import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sql } from '@chkit/core'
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

test('literal whitespace survives generate, migrate and drift for views and table clauses', async () => {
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
    const digits = sql`SELECT match('12', '^\\d+$') AS digits`
    expect(await db.query(digits.sql)).toEqual([{ digits: 1 }])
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
    const writeSchema = (label: string) => writeFile(join(dir, 'schema.ts'), `
import { sql, table, view } from ${JSON.stringify(CORE_ENTRY)}
const label = ${JSON.stringify(label)}
const value = ${JSON.stringify(value)}
const matches = sql\`s = \${label}\`
export const events = table({
  database: '${database}', name: 'events', engine: 'MergeTree()', orderBy: ['id'],
  columns: [{ name: 'id', type: 'UInt32' }, { name: 's', type: 'String' }, { name: 'ts', type: 'DateTime' }],
  partitionBy: matches.sql,
  ttl: sql\`ts + toIntervalDay(if(\${matches}, 2, 1))\`.sql,
  constraints: [{ name: 'label_check', check: matches.sql }],
  indexes: [{ name: 'by_label', expression: matches.sql, type: 'minmax', granularity: 1 }],
  projections: [{ name: 'labels', query: sql\`SELECT id, \${matches} AS flag ORDER BY id\`.sql }],
})
const alias = ${JSON.stringify(alias)}
const projection = sql\`\${value} AS \${sql.id(alias)}, \${label} AS label\`
export const report = view({
  database: '${database}', name: 'report', as: sql\`SELECT \${projection}\`,
})
`)
    const label = "a  b'; --"
    await writeSchema(label)
    cli('generate', '--name', 'initial')
    cli('migrate', '--execute')
    await waitForView(db, database, 'report')
    expect(await db.query(`SELECT * FROM ${database}.report`)).toEqual([{ [alias]: value, label }])
    expect(cli('generate', '--dryrun')).toMatchObject({ operationCount: 0 })
    expect(cli('drift')).toMatchObject({ drifted: false, objectDrift: [], tableDrift: [] })

    await writeSchema(label.replace('  ', ' '))
    cli('generate', '--name', 'one_space')
    expect(cli('drift')).toMatchObject({
      drifted: true,
      objectDrift: [{ object: `${database}.report`, code: 'query_mismatch' }],
      tableDrift: [{
        table: `${database}.events`,
        reasonCodes: expect.arrayContaining([
          'partition_by_mismatch', 'ttl_mismatch', 'constraint_mismatch', 'index_mismatch', 'projection_mismatch',
        ]),
      }],
    })
  } finally {
    await dropDatabase(db, database)
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)
