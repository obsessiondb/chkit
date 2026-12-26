import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'

import {
  createJournalTableName,
  createLiveExecutor,
  createPrefix,
  formatTestDiagnostic,
  getLiveEnv,
  quoteIdent,
  runCli,
  waitForTable,
} from './e2e-testkit.js'

describe('@chkit/cli migrate --setting e2e (#321)', () => {
  // #790: async_insert and wait_for_async_insert are defaults --setting may
  // override, used as written on sync and async statements with one warning,
  // and sent after a --setting profile, so the profile cannot change them.
  // chkit-py: test_migrate_settings_e2e.py.
  test('insert setting overrides are sent as written, after a settings profile, with one warning', async () => {
    const liveEnv = getLiveEnv()
    const executor = createLiveExecutor(liveEnv)
    const database = liveEnv.clickhouseDatabase
    const journalTable = createJournalTableName('insert_override')
    const prefix = createPrefix('insert_override')
    const sink = `${prefix}sink`
    const profile = `${prefix}fire_and_forget`
    const qualifiedSink = `${quoteIdent(database)}.${quoteIdent(sink)}`
    const dir = await mkdtemp(join(tmpdir(), 'chkit-insert-override-e2e-'))
    const migrationsDir = join(dir, 'chkit/migrations')
    const configPath = join(dir, 'clickhouse.config.ts')
    const migrate = (settings: string[], flags: string[] = []) =>
      runCli(dir, ['migrate', '--config', configPath, '--apply', ...flags, ...settings.flatMap((setting) => ['--setting', setting])], { CHKIT_JOURNAL_TABLE: journalTable, CI: '1' })
    const writeMigration = (name: string, first: number) =>
      writeFile(
        join(migrationsDir, name),
        `INSERT INTO ${qualifiedSink} VALUES (${first});\n` +
          `-- operation: load_table_data key=table:${database}.${sink} risk=caution mode=async\n` +
          `INSERT INTO ${qualifiedSink} SELECT ${first + 1};\n`,
        'utf8',
      )
    const stored = async () => Number((await executor.query<{ n: string }>(`SELECT toString(count()) AS n FROM ${qualifiedSink}`))[0]?.n)
    const sentSettings = async (tag?: string) => {
      await executor.command('SYSTEM FLUSH LOGS')
      // Settings lists a setting only when its value is not the server's default.
      const effective = (name: string) => `if(mapContains(Settings, '${name}'), Settings['${name}'], (SELECT default FROM system.settings WHERE name = '${name}')) AS ${name}`
      return await executor.query<{ async_insert: string; wait_for_async_insert: string }>(
        `SELECT ${effective('async_insert')}, ${effective('wait_for_async_insert')} FROM system.query_log ` +
          `WHERE type = 'QueryFinish' AND query_kind = 'Insert' AND ` +
          (tag === undefined
            ? `has(tables, '${database}.${journalTable}')`
            : `Settings['log_comment'] = '${tag}' AND has(tables, '${database}.${sink}')`),
      )
    }
    const warnings = (stderr: string) => stderr.split('\n').filter((line) => line.startsWith('Warning: ') && line.includes('what every migration write sets by default'))

    const writeConfig = (url: string) =>
      writeFile(
        configPath,
        `export default {\n  schema: '${join(dir, 'schema.ts')}',\n  outDir: '${join(dir, 'chkit')}',\n  migrationsDir: '${migrationsDir}',\n  metaDir: '${join(dir, 'chkit/meta')}',\n` +
          `  clickhouse: { url: '${url}', username: '${liveEnv.clickhouseUser}', password: '${liveEnv.clickhousePassword}', database: '${database}' },\n}\n`,
        'utf8',
      )
    try {
      await mkdir(migrationsDir, { recursive: true })
      await writeConfig(liveEnv.clickhouseUrl)
      // Fire-and-forget: without chkit's settings after it, an INSERT would
      // return with its rows still buffered for 3 s.
      await executor.command(
        `CREATE SETTINGS PROFILE ${quoteIdent(profile)} SETTINGS async_insert = 1, wait_for_async_insert = 0, async_insert_use_adaptive_busy_timeout = 0, async_insert_busy_timeout_max_ms = 3000`,
      )
      await executor.command(`CREATE TABLE ${qualifiedSink} (id UInt64) ENGINE = MergeTree ORDER BY id`)
      await waitForTable(executor, database, sink)

      // A profile, and async_insert at chkit's default in another spelling:
      // no warning, and both statements are stored when the run exits.
      await writeMigration('20990101000000_first.sql', 1)
      const profiled = migrate([`log_comment=${prefix}a`, `profile=${profile}`, 'async_insert=FALSE'])
      expect(profiled.exitCode, formatTestDiagnostic('migrate --apply with a profile failed', profiled)).toBe(0)
      expect(warnings(profiled.stderr)).toEqual([])
      expect(await stored()).toBe(2)
      expect(await sentSettings(`${prefix}a`)).toEqual([
        { async_insert: '0', wait_for_async_insert: '1' },
        { async_insert: '0', wait_for_async_insert: '1' },
      ])

      // An override is used as written on both statements, with one warning.
      await writeMigration('20990101000001_second.sql', 3)
      const overridden = migrate([`log_comment=${prefix}b`, 'async_insert=true'])
      expect(overridden.exitCode, formatTestDiagnostic('migrate --apply with an override failed', overridden)).toBe(0)
      expect(warnings(overridden.stderr)).toEqual([
        'Warning: --setting overrides what every migration write sets by default: async_insert=true (an INSERT is queued as an asynchronous insert, which migrate cannot cancel).',
      ])
      expect(await stored()).toBe(4)
      expect(await sentSettings(`${prefix}b`)).toEqual([
        { async_insert: '1', wait_for_async_insert: '1' },
        { async_insert: '1', wait_for_async_insert: '1' },
      ])

      // #879: a URL override follows the profile too. Journal writes stay durable.
      const url = new URL(liveEnv.clickhouseUrl)
      url.searchParams.set('ch_async_insert', '1')
      await writeConfig(url.href)
      const invalid = migrate([], ['--retry', 'a', '--abandon', 'b'])
      expect(invalid.exitCode).toBe(1)
      expect(warnings(invalid.stderr)).toEqual([])
      await writeMigration('20990101000002_url.sql', 5)
      const fromUrl = migrate([`log_comment=${prefix}c`, `profile=${profile}`], ['--json'])
      expect(fromUrl.exitCode, formatTestDiagnostic('migrate with a URL override failed', fromUrl)).toBe(0)
      expect(warnings(fromUrl.stderr)).toEqual([
        'Warning: clickhouse.url overrides what every migration write sets by default: async_insert=1 (an INSERT is queued as an asynchronous insert, which migrate cannot cancel).',
      ])
      expect(await stored()).toBe(6)
      expect(await sentSettings(`${prefix}c`)).toEqual([
        { async_insert: '1', wait_for_async_insert: '1' },
        { async_insert: '1', wait_for_async_insert: '1' },
      ])

      await writeMigration('20990101000003_flag_wins.sql', 7)
      const flagWins = migrate([`log_comment=${prefix}d`, `profile=${profile}`, 'async_insert=0'])
      expect(flagWins.exitCode, formatTestDiagnostic('migrate with a flag and URL override failed', flagWins)).toBe(0)
      expect(warnings(flagWins.stderr)).toEqual([])
      expect(await stored()).toBe(8)
      expect(await sentSettings(`${prefix}d`)).toEqual([
        { async_insert: '0', wait_for_async_insert: '1' },
        { async_insert: '0', wait_for_async_insert: '1' },
      ])
      const journalSettings = await sentSettings()
      expect(journalSettings.length).toBeGreaterThan(0)
      for (const settings of journalSettings) {
        expect(settings).toEqual({ async_insert: '0', wait_for_async_insert: '1' })
      }
    } finally {
      await executor.command(`DROP TABLE IF EXISTS ${qualifiedSink} SYNC`)
      await executor.command(`DROP TABLE IF EXISTS ${quoteIdent(database)}.${quoteIdent(journalTable)} SYNC`)
      await executor.command(`DROP SETTINGS PROFILE IF EXISTS ${quoteIdent(profile)}`)
      await executor.close()
      await rm(dir, { recursive: true, force: true })
    }
  }, 120_000)
})
