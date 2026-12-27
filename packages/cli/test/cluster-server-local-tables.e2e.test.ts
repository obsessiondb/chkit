import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { waitForDDLPropagation } from '@chkit/clickhouse'

import { createJournalTableName, createLiveExecutor, createPrefix, formatTestDiagnostic, runCli } from '../src/test/e2e-testkit.js'

// ObsessionDB keeps a Memory table on the server that created it. The test
// cluster gives the same picture without `clickhouse.cluster`: chkit finds both
// servers through the `default` cluster, a table in the Atomic database exists
// on one of them, and the journal is in a Replicated database, on both.
//
// Outside src/, excluded from default CI. Run via `bun run test:cluster` after
// `bun run cluster:up`. Hard-fails (never skips) if a server is unreachable.
const NODES = [process.env.CLICKHOUSE_URL ?? 'http://localhost:8123', process.env.CHKIT_CLUSTER_E2E_URL2 ?? 'http://localhost:8124'] as const
const USER = process.env.CLICKHOUSE_USER ?? 'default'
const PASSWORD = process.env.CLICKHOUSE_PASSWORD ?? 'clusterpass'

function executorFor(url: string, database: string) {
  return createLiveExecutor({ clickhouseUrl: url, clickhouseUser: USER, clickhousePassword: PASSWORD, clickhouseDatabase: database })
}

test('migrate creates, changes and drops a Memory table that one of two servers holds', async () => {
  const prefix = createPrefix('serverlocal')
  const local = `${prefix}local`
  const replicated = `${prefix}replicated`
  const nodes = NODES.map((url) => executorFor(url, 'default'))
  const [node1] = nodes as [ReturnType<typeof executorFor>]
  const env = { CHKIT_JOURNAL_TABLE: createJournalTableName('serverlocal') }
  const dir = await mkdtemp(join(tmpdir(), 'chkit-server-local-e2e-'))
  const configPath = join(dir, 'clickhouse.config.ts')
  const migrate = async (name: string, statements: Array<[type: string, key: string, sql: string]>) => {
    await writeFile(
      join(dir, 'migrations', name),
      statements.map(([type, key, sql]) => `-- operation: ${type} key=${key} risk=safe\n${sql};\n`).join('\n'),
    )
    const result = runCli(dir, ['migrate', '--config', configPath, '--apply', '--allow-destructive', '--json'], env)
    expect(result.exitCode, formatTestDiagnostic(name, result)).toBe(0)
    return result
  }

  try {
    for (const node of nodes) {
      await node.command(`CREATE DATABASE ${local}`)
      await node.command(`CREATE DATABASE ${replicated} ENGINE = Replicated('/chkit/${replicated}', '{shard}', '{replica}')`)
    }
    await mkdir(join(dir, 'migrations'))
    await writeFile(
      configPath,
      `export default ${JSON.stringify({
        schema: './schema.ts',
        outDir: '.',
        migrationsDir: './migrations',
        metaDir: './meta',
        clickhouse: { url: NODES[0], username: USER, password: PASSWORD, database: replicated },
      })}\n`,
    )

    const created = await migrate('20990101000000_create.sql', [
      ['create_table', `table:${local}.m`, `CREATE TABLE ${local}.m (id UInt64, v String) ENGINE = Memory`],
      ['create_table', `table:${local}.other`, `CREATE TABLE ${local}.other (id UInt64) ENGINE = Memory`],
      ['create_table', `table:${replicated}.t`, `CREATE TABLE ${replicated}.t (id UInt64) ENGINE = MergeTree ORDER BY id`],
    ])
    expect(created.stderr).toContain(`${local}.m is a Memory table listed only on server ch1`)
    expect(created.stderr).not.toContain(`${replicated}.t is`)

    await migrate('20990101000001_alter.sql', [
      ['alter_table_add_column', `table:${local}.m:column:a`, `ALTER TABLE ${local}.m ADD COLUMN a UInt8`],
      ['alter_table_modify_column', `table:${local}.m:column:v`, `ALTER TABLE ${local}.m MODIFY COLUMN v String DEFAULT 'x'`],
      ['alter_table_rename_column', `table:${local}.m:column_rename:v:w`, `ALTER TABLE ${local}.m RENAME COLUMN v TO w`],
      ['alter_table_drop_column', `table:${local}.m:column:a`, `ALTER TABLE ${local}.m DROP COLUMN a`],
      ['alter_table_modify_comment', `table:${local}.m:comment`, `ALTER TABLE ${local}.m MODIFY COMMENT 'c'`],
      ['exchange_tables', `table:${local}.m:exchange`, `EXCHANGE TABLES ${local}.m AND ${local}.other`],
      ['alter_table_rename_table', `table:${local}.renamed:rename_table`, `RENAME TABLE ${local}.other TO ${local}.renamed`],
    ])
    expect(
      await node1.query(`SELECT name, default_expression FROM system.columns WHERE database = '${local}' AND table = 'renamed' ORDER BY position`),
    ).toEqual([{ name: 'id', default_expression: '' }, { name: 'w', default_expression: "'x'" }])

    await migrate('20990101000002_drop.sql', [
      ['drop_table', `table:${local}.m`, `DROP TABLE IF EXISTS ${local}.m`],
      ['drop_table', `table:${local}.renamed`, `DROP TABLE IF EXISTS ${local}.renamed`],
    ])

    await node1.command(`CREATE TABLE ${local}.t (id UInt64) ENGINE = MergeTree ORDER BY id`)
    await expect(
      waitForDDLPropagation(node1, 'create_table', `table:${local}.t`, { deadlineMs: 1_500 }),
    ).rejects.toThrow(`waitForTable: ${local}.t not yet visible`)
  } finally {
    for (const node of nodes) {
      await node.command(`DROP DATABASE IF EXISTS ${local} SYNC`)
      await node.command(`DROP DATABASE IF EXISTS ${replicated} SYNC`)
      await node.close()
    }
  }
}, 120_000)
