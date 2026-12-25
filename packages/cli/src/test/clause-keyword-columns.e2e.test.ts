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
  const stored = () => db.query<{ sorting_key?: string }>(`SELECT name, partition_key, sorting_key,
    extract(create_table_query, ' TTL d.*') AS ttl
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
    // The two spaces tell the expired rows apart, and the keys of different rows.
    const literal = (text: string) => ({
      expiry: `ORDER BY tags[1] TTL d + INTERVAL 1 DAY DELETE WHERE settings = 1 AND comment = '${text}'`,
      keyed: `ORDER BY cityHash64(settings, '${text}', comment)`,
      routed: `PARTITION BY cityHash64(settings, '${text}', comment) ORDER BY ttl`,
    })
    for (const [name, options] of Object.entries(literal('TTL ;  SETTINGS b = 1'))) await create(name, options)
    const original = await stored()

    await pull()
    cli('generate')
    expect(cli('drift').drifted).toBe(false)

    await dropDatabase(db, database)
    cli('migrate', '--apply')
    // ClickHouse 26.12 keeps the parentheses chkit writes around a key.
    expect((await stored()).map((row, i) => {
      const key = original[i]?.sorting_key
      return row.sorting_key === `(${key})` ? { ...row, sorting_key: key } : row
    })).toEqual(original)
    expect(cli('check', '--strict').drifted).toBe(false)
    await pull()
    expect(cli('generate', '--dryrun').operationCount).toBe(0)

    await db.command(`INSERT INTO ${database}.expiry (settings, ttl, comment, d) VALUES
      (1, 1, 'TTL ;  SETTINGS b = 1', '2020-01-01'), (1, 2, 'TTL ; SETTINGS b = 1', '2020-01-01'),
      (2, 3, 'TTL ;  SETTINGS b = 1', '2020-01-01'), (1, 4, 'TTL ;  SETTINGS b = 1', today())`)
    await db.command(`ALTER TABLE ${database}.expiry MATERIALIZE TTL SETTINGS mutations_sync = 2`)
    expect(await db.query(`SELECT ttl FROM ${database}.expiry ORDER BY ttl`)).toEqual([{ ttl: 2 }, { ttl: 3 }, { ttl: 4 }])

    await db.command(`DROP TABLE ${database}.issue SYNC`)
    await create('issue', 'ORDER BY ttl SETTINGS index_granularity = 1024')
    for (const [name, options] of Object.entries(literal('TTL ; SETTINGS b = 1'))) {
      await db.command(`DROP TABLE ${database}.${name} SYNC`)
      await create(name, options)
    }
    await db.command(`ALTER TABLE ${database}.partitioned MODIFY TTL d + INTERVAL 2 DAY`)
    const drifted: { table: string; reasonCodes: string[] }[] = cli('drift').tableDrift
    expect(Object.fromEntries(drifted.map((item) => [item.table.split('.')[1], item.reasonCodes]))).toEqual({
      issue: ['primary_key_mismatch', 'order_by_mismatch'],
      partitioned: ['ttl_mismatch'],
      expiry: ['ttl_mismatch'],
      keyed: ['primary_key_mismatch', 'order_by_mismatch'],
      routed: ['partition_by_mismatch'],
    })
    await pull()
    const { operations } = cli('generate', '--dryrun') as { operations: { type: string; key: string }[] }
    expect(operations.map((op) => `${op.type} ${op.key.split('.')[1]}`).sort()).toEqual([
      'alter_table_modify_ttl expiry:ttl', 'alter_table_modify_ttl partitioned:ttl',
      'create_table issue', 'create_table keyed', 'create_table routed',
      'drop_table issue', 'drop_table keyed', 'drop_table routed',
    ])
  } finally {
    await dropDatabase(db, database)
    await db.command(`DROP TABLE IF EXISTS ${journal}`)
    await db.close()
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 120_000)
