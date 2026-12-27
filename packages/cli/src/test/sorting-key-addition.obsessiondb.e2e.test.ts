import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createJournalTableName,
  createLiveExecutor,
  createPrefix,
  dropDatabase,
  formatTestDiagnostic,
  getLiveEnv,
  pollUntil,
  waitForColumn,
  waitForRows,
  waitForTable,
  waitForTableAbsent,
} from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'

test('Node CLI extends a populated sorting key in place and replays the migrations from scratch', async () => {
  const database = createPrefix('sort_key')
  const env = getLiveEnv()
  const db = createLiveExecutor(env)
  const journal = createJournalTableName('sort_key')
  const dir = await mkdtemp(join(tmpdir(), 'chkit-sort-key-'))
  const cli = (...args: string[]) => {
    const result = spawnWithTimeout(['node', join(import.meta.dir, '../../dist/bin/chkit.js'), ...args, '--json'], {
      cwd: dir, env: { CHKIT_JOURNAL_TABLE: journal },
    })
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(0)
    return JSON.parse(result.stdout)
  }
  const schema = join(dir, 'schema.ts')
  const writeSchema = (extended: boolean) => writeFile(schema, `
export const events = {
  kind: 'table', database: '${database}', name: 'events', engine: 'MergeTree()',
  columns: [
    { name: 'tenant', type: 'UInt32' }, { name: 'id', type: 'UInt32' },
    ${extended ? "{ name: 'seq', type: 'UInt64' }" : ''}
  ],
  primaryKey: ['tenant'], orderBy: ['tenant', 'cityHash64(id)'${extended ? ", 'seq'" : ''}],
}`)
  const keys = () => db.query<{ primary_key: string, sorting_key: string }>(`SELECT primary_key, sorting_key FROM system.tables WHERE database = '${database}' AND name = 'events'`)
  try {
    await db.command(`CREATE DATABASE ${database}`)
    await writeFile(join(dir, 'clickhouse.config.ts'), `export default ${JSON.stringify({
      schema, outDir: join(dir, 'chkit'),
      clickhouse: {
        url: env.clickhouseUrl, username: env.clickhouseUser,
        password: env.clickhousePassword, database,
      },
    })}`)
    await writeSchema(false)
    cli('generate', '--name', 'initial')
    cli('migrate', '--execute')
    await waitForTable(db, database, 'events')
    const [original] = await keys()
    const expected = [{ primary_key: original?.primary_key, sorting_key: 'tenant, cityHash64(id), seq' }]
    await db.command(`INSERT INTO ${database}.events VALUES (1, 7), (2, 8)`)
    await writeSchema(true)
    expect(cli('generate', '--dryrun')).toMatchObject({
      operationCount: 1,
      operations: [{
        type: 'alter_table_add_column', key: `table:${database}.events:column:seq`, risk: 'caution',
        sql: expect.stringContaining('ADD COLUMN IF NOT EXISTS `seq` UInt64, MODIFY ORDER BY (`tenant`, cityHash64(id), `seq`)'),
      }],
    })
    cli('generate', '--name', 'extend')
    expect(cli('drift').tableDrift[0].reasonCodes).toContain('order_by_mismatch')
    expect(cli('migrate', '--execute').applied).toHaveLength(1)
    await waitForColumn(db, database, 'events', 'seq')
    expect(await pollUntil(keys, (found) => Bun.deepEquals(found, expected))).toEqual(expected)
    await db.command(`INSERT INTO ${database}.events VALUES (1, 7, 2), (1, 7, 1)`)
    const rows = await waitForRows(db,
      `SELECT tenant, id, toUInt32(seq) AS n FROM ${database}.events ORDER BY tenant, cityHash64(id), seq`,
      result => result.length === 4
    )
    expect(rows).toEqual([
      { tenant: 1, id: 7, n: 0 }, { tenant: 1, id: 7, n: 1 }, { tenant: 1, id: 7, n: 2 }, { tenant: 2, id: 8, n: 0 },
    ])
    expect(cli('generate', '--dryrun').operationCount).toBe(0)
    expect(cli('migrate', '--execute').pending).toEqual([])
    expect(cli('check', '--strict')).toMatchObject({ ok: true, drifted: false })

    await dropDatabase(db, database)
    await waitForTableAbsent(db, database, 'events')
    await waitForTableAbsent(db, database, journal)
    await db.command(`CREATE DATABASE ${database}`)
    expect(cli('migrate', '--execute').applied).toHaveLength(2)
    await waitForColumn(db, database, 'events', 'seq')
    expect(await keys()).toEqual(expected)
    expect(cli('drift')).toMatchObject({ drifted: false, tableDrift: [] })
  } finally {
    await dropDatabase(db, database)
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 240_000)
