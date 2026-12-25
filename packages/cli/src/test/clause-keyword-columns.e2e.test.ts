import { expect, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'
import { createJournalTableName, createLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic } from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'
import { createFixture } from './testkit.test'

test('tables with columns named after clauses survive pull, replay and drift', async () => {
  const database = createPrefix('clause_names')
  const journal = createJournalTableName('clause_names')
  const db = createLiveExecutor(LOCAL_STACK_ENV)
  const fixture = await createFixture()
  const cli = (...args: string[]) => {
    const result = spawnWithTimeout(['node', join(import.meta.dir, '../../dist/bin/chkit.js'), ...args, '--json'],
      { cwd: fixture.dir, env: { CHKIT_JOURNAL_TABLE: journal } })
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(0)
    return JSON.parse(result.stdout)
  }
  const create = (name: string, options: string) => db.command(`CREATE TABLE ${database}.${name}
    (settings UInt8, ttl UInt8, \`and\` UInt8, comment String, tags Array(UInt8), d Date) ENGINE = MergeTree ${options}`)
  const stored = () => db.query(`SELECT name, partition_key, sorting_key,
    extract(create_table_query, ' (?:TTL d|SETTINGS index).*') AS tail
    FROM system.tables WHERE database = '${database}' ORDER BY name`)
  const pull = async () => {
    cli('pull', '--database', database, '--out-file', fixture.schemaPath, '--force')
    const source = await readFile(fixture.schemaPath, 'utf8')
    await writeFile(fixture.schemaPath, source.replace("'@chkit/core'", JSON.stringify(join(import.meta.dir, '../../../core/dist/index.js'))))
  }
  try {
    const { clickhouseUrl: url, clickhouseUser: username, clickhousePassword: password } = LOCAL_STACK_ENV
    await writeFile(fixture.configPath, `export default ${JSON.stringify({
      schema: fixture.schemaPath, clickhouse: { url, username, password, database: 'default' },
    })}`)
    await db.command(`CREATE DATABASE ${database}`)
    await create('issue', 'ORDER BY settings SETTINGS index_granularity = 1024')
    await create('partitioned', 'PARTITION BY ttl ORDER BY `and` TTL d + INTERVAL 1 DAY SETTINGS index_granularity = 1024')
    await create('subscript', `ORDER BY tags[1] TTL d + INTERVAL 1 DAY
      DELETE WHERE settings = 1 AND comment = 'x; SETTINGS a = 1' SETTINGS index_granularity = 1024`)
    const original = await stored()

    await pull()
    cli('generate')
    expect(cli('drift').drifted).toBe(false)

    await dropDatabase(db, database)
    cli('migrate', '--apply')
    expect(await stored()).toEqual(original)
    expect(cli('check', '--strict').drifted).toBe(false)
    await pull()
    expect(cli('generate', '--dryrun').operationCount).toBe(0)

    await db.command(`DROP TABLE ${database}.issue SYNC`)
    await create('issue', 'ORDER BY ttl SETTINGS index_granularity = 1024')
    await db.command(`ALTER TABLE ${database}.partitioned MODIFY TTL d + INTERVAL 2 DAY`)
    expect(cli('drift').tableDrift).toEqual([
      expect.objectContaining({ table: `${database}.issue`, reasonCodes: ['primary_key_mismatch', 'order_by_mismatch'] }),
      expect.objectContaining({ table: `${database}.partitioned`, reasonCodes: ['ttl_mismatch'] }),
    ])
  } finally {
    await dropDatabase(db, database)
    await db.command(`DROP TABLE IF EXISTS ${journal}`)
    await db.close()
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 120_000)
