import { describe, expect, test } from 'bun:test'
import { rm, writeFile } from 'node:fs/promises'
import { waitForDDLPropagation } from '@chkit/clickhouse'

import {
  CORE_ENTRY,
  createJournalTableName,
  createLiveExecutor,
  createPrefix,
  formatTestDiagnostic,
  getLiveEnv,
  quoteIdent,
  runCli,
  runCliWithRetry,
  waitForColumn,
  waitForRows,
  waitForTable,
} from './e2e-testkit.js'
import { createFixture } from './drift-fixture.js'

const onObsessionDB = process.env.CHKIT_E2E_TARGET === 'obsessiondb'

interface DriftPayload {
  drifted: boolean
  tableDrift: Array<{ table: string; reasonCodes: string[]; missingColumns: string[]; extraColumns: string[]; changedColumns: string[] }>
}

describe('@chkit/cli drift Nested e2e', () => {
  const liveEnv = getLiveEnv()

  // #867: ClickHouse stores `n Nested(x T)` as `n.x Array(T)` with the default
  // flatten_nested = 1, and whole with flatten_nested = 0. The setting is not
  // kept with the table, so the whole one is created out of band and declared
  // without it; the migration's CREATE TABLE IF NOT EXISTS leaves it as it is.
  test('a Nested column compares as its flattened leaves, or whole when stored unflattened (#867)', async () => {
    const executor = createLiveExecutor(liveEnv)
    const database = liveEnv.clickhouseDatabase
    const prefix = createPrefix('drift_nested')
    const flat = `${prefix}flat`
    const whole = `${prefix}whole`
    const journalTable = createJournalTableName('drift_nested')
    const cliEnv = { CHKIT_JOURNAL_TABLE: journalTable }
    const fixture = await createFixture({ database, usersTableName: flat })
    const flatObject = `${quoteIdent(database)}.${quoteIdent(flat)}`
    const wholeObject = `${quoteIdent(database)}.${quoteIdent(whole)}`
    const drift = () => {
      const result = runCli(fixture.dir, ['drift', '--config', fixture.configPath, '--json'], cliEnv)
      if (result.exitCode !== 0) throw new Error(formatTestDiagnostic('drift failed', result))
      return JSON.parse(result.stdout) as DriftPayload
    }
    const check = () => runCli(fixture.dir, ['check', '--strict', '--config', fixture.configPath, '--json'], cliEnv)

    try {
      await executor.command(`CREATE TABLE ${wholeObject} (id UInt64, n Nested(x UInt32, y String)) ENGINE = MergeTree() ORDER BY id SETTINGS flatten_nested = 0`)
      await writeFile(fixture.schemaPath, `import { schema, table } from '${CORE_ENTRY}'
export default schema(
  table({
    database: '${database}', name: '${flat}', engine: 'MergeTree()', orderBy: ['id'],
    columns: [
      { name: 'id', type: 'UInt64' },
      { name: 'n', type: 'Nested(x UInt32, y Nullable(String), \`z z\` LowCardinality(String))', comment: 'nested', codec: { kind: 'ZSTD', level: 3 } },
    ],
  }),
  table({
    database: '${database}', name: '${whole}', engine: 'MergeTree()', orderBy: ['id'],
    columns: [
      { name: 'id', type: 'UInt64' },
      { name: 'n', type: 'Nested(x UInt32, y String)' },
    ],
  }),
)
`, 'utf8')
      const generated = runCli(fixture.dir, ['generate', '--config', fixture.configPath, '--json'], cliEnv)
      if (generated.exitCode !== 0) throw new Error(formatTestDiagnostic('generate failed', generated))
      const migrated = await runCliWithRetry(
        fixture.dir, ['migrate', '--config', fixture.configPath, '--execute', '--json'], { extraEnv: cliEnv }
      )
      if (migrated.exitCode !== 0) throw new Error(formatTestDiagnostic('migrate failed', migrated))
      await waitForTable(executor, database, flat)
      await waitForTable(executor, database, whole)
      await waitForColumn(executor, database, flat, 'n.x')
      await waitForColumn(executor, database, whole, 'n')

      expect(drift()).toMatchObject({ drifted: false, tableDrift: [] })
      const clean = check()
      expect(clean.exitCode).toBe(0)
      expect(JSON.parse(clean.stdout)).toMatchObject({ ok: true, drifted: false, failedChecks: [] })

      // One out-of-band ALTER at a time, each on every replica before the next (#709).
      const alter = async (statement: string, kind: string, target: string) => {
        await executor.command(statement)
        await waitForDDLPropagation(executor, kind, target, { statement })
      }
      // A leaf changed, one dropped and one added beside the declared ones, and
      // the whole Nested column changed.
      await alter(`ALTER TABLE ${flatObject} MODIFY COLUMN \`n.x\` Array(UInt64)`, 'alter_table_modify_column', `table:${database}.${flat}:column:n.x`)
      await alter(`ALTER TABLE ${flatObject} DROP COLUMN \`n.y\``, 'alter_table_drop_column', `table:${database}.${flat}:column:n.y`)
      await alter(`ALTER TABLE ${flatObject} ADD COLUMN \`n.w\` Array(String)`, 'alter_table_add_column', `table:${database}.${flat}:column:n.w`)
      // ObsessionDB splits the whole column into its leaves on this ALTER (#930),
      // so there the table stays as declared and must not drift.
      if (!onObsessionDB) {
        await alter(`ALTER TABLE ${wholeObject} MODIFY COLUMN n Nested(x UInt64, y String)`, 'alter_table_modify_column', `table:${database}.${whole}:column:n`)
      }
      await waitForRows<{ table: string; name: string; type: string }>(executor,
        `SELECT table, name, type FROM system.columns WHERE database = '${database}' AND table IN ('${flat}', '${whole}')`,
        (rows) => rows.some((row) => row.name === 'n.w') && !rows.some((row) => row.name === 'n.y') &&
          rows.some((row) => row.name === 'n.x' && row.type === 'Array(UInt64)') &&
          (onObsessionDB || rows.some((row) => row.table === whole && row.type === 'Nested(x UInt64, y String)')),
        'Nested changes'
      )
      const changed = drift()
      expect(changed.drifted).toBe(true)
      expect(changed.tableDrift).toEqual([
        expect.objectContaining({
          table: `${database}.${flat}`,
          reasonCodes: ['missing_column', 'extra_column', 'changed_column'],
          missingColumns: ['n.y'],
          extraColumns: ['n.w'],
          changedColumns: ['n.x'],
        }),
        ...(onObsessionDB ? [] : [expect.objectContaining({
          table: `${database}.${whole}`,
          reasonCodes: ['changed_column'],
          missingColumns: [],
          extraColumns: [],
          changedColumns: ['n'],
        })]),
      ])
      const strict = check()
      expect(strict.exitCode).toBe(1)
      expect(JSON.parse(strict.stdout)).toMatchObject({ ok: false, drifted: true, failedChecks: ['schema_drift'] })
    } finally {
      await executor.command(`DROP TABLE IF EXISTS ${flatObject}`)
      await executor.command(`DROP TABLE IF EXISTS ${wholeObject}`)
      await executor.command(`DROP TABLE IF EXISTS ${quoteIdent(database)}.${quoteIdent(journalTable)}`)
      await executor.close()
      await rm(fixture.dir, { recursive: true, force: true })
    }
  }, 240_000)
})
