import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CORE_ENTRY,
  createJournalTableName,
  createLiveExecutor,
  createPrefix,
  formatTestDiagnostic,
  getLiveEnv,
  pollUntil,
  quoteIdent,
  runCli,
  runCliWithRetry,
  startCli,
  waitForTable,
} from './e2e-testkit.js'

/**
 * #760: a materialized view whose query changes and whose target stays the
 * same is changed with ALTER TABLE ... MODIFY QUERY, so it keeps feeding its
 * target while the migration runs. chkit-py's
 * tests/test_mv_modify_query_e2e.py runs the same cases.
 */

const env = getLiveEnv()

interface Fixture {
  dir: string
  configPath: string
  schemaPath: string
  cliEnv: Record<string, string>
  database: string
}

describe('materialized view query change e2e (#760)', () => {
  test(
    'a query-only change delivers every row once while migrate runs, and again after a lost journal',
    async () => {
      const fixture = await createFixture('mvq_live')
      const executor = createLiveExecutor(env)
      const { database } = fixture
      const events = eventsTable(database, [
        { name: 'ts', type: 'DateTime' },
        { name: 'id', type: 'UUID' },
        { name: 'kind', type: 'String' },
      ])
      const delivered = {
        database,
        name: 'delivered',
        engine: 'MergeTree()',
        columns: events.columns.slice(1),
        orderBy: ['id'],
      }
      const writeView = (where: string) =>
        writeSchema(fixture, [
          `table(${JSON.stringify(events)})`,
          `table(${JSON.stringify(delivered)})`,
          `materializedView(${JSON.stringify({ database, name: 'delivered_mv', to: { database, name: 'delivered' }, as: `SELECT id, kind FROM ${database}.events${where}` })})`,
        ])
      const expected: string[] = []
      // Every insert holds one new row and one duplicate pair. Shared tables
      // drop an insert whose block repeats an earlier one, so that is off.
      const insert = async (kind: string, { reaches = true, client = executor } = {}) => {
        const [single, twice] = [randomUUID(), randomUUID()]
        const rows = [single, twice, twice]
        await client.command(
          `INSERT INTO ${quoteIdent(database)}.events SETTINGS async_insert = 0, insert_deduplicate = 0 VALUES ${rows.map((id) => `(now(), '${id}', '${kind}')`).join(', ')}`
        )
        if (reaches) expected.push(...rows.map((id) => `${id} ${kind}`))
      }
      const expectDelivered = async () => {
        const rows = () =>
          executor
            .query<{ row: string }>(`SELECT concat(toString(id), ' ', kind) AS row FROM ${quoteIdent(database)}.delivered`)
            .then((found) => found.map(({ row }) => row).sort())
        const wanted = expected.toSorted()
        expect(await pollUntil(rows, (found) => Bun.deepEquals(found, wanted))).toEqual(wanted)
      }
      let migrate: ReturnType<typeof startCli> | undefined
      try {
        await writeView('')
        await generateAndMigrate(fixture, 'init', [])
        await insert('click')
        await insert('heart  beat')

        // Only the kind with two spaces is filtered out.
        const filter = " WHERE kind != 'heart  beat'"
        await writeView(filter)
        expect(plan(fixture)).toEqual([
          {
            type: 'alter_materialized_view_modify_query',
            sql: `ALTER TABLE ${database}.delivered_mv MODIFY QUERY\nSELECT id, kind FROM ${database}.events${filter};`,
          },
        ])
        const generate = runCli(fixture.dir, ['generate', '--config', fixture.configPath, '--name', 'filter', '--json'], fixture.cliEnv)
        expect(generate.exitCode, formatTestDiagnostic('generate filter', generate)).toBe(0)

        const args = ['migrate', '--config', fixture.configPath, '--apply', '--json']
        migrate = startCli(fixture.dir, args, fixture.cliEnv)
        let finished = false
        const outcome = migrate.result.finally(() => {
          finished = true
        })
        const before = expected.length
        const writer = async () => {
          const client = createLiveExecutor(env)
          try {
            while (!finished) await insert('click', { client })
          } finally {
            await client.close()
          }
        }
        await Promise.all([writer(), writer(), writer()])
        const result = await outcome
        expect(result.exitCode, formatTestDiagnostic('migrate filter', result)).toBe(0)
        expect(expected.length).toBeGreaterThan(before)
        await insert('heart beat')
        await insert('heart  beat', { reaches: false })
        await expectDelivered()
        expectNoDrift(fixture)

        // A retry that no longer knows what ran applies the statement again.
        await executor.command(
          `TRUNCATE TABLE ${quoteIdent(env.clickhouseDatabase)}.${quoteIdent(fixture.cliEnv.CHKIT_JOURNAL_TABLE ?? '')}`
        )
        const retry = await runCliWithRetry(fixture.dir, args, { extraEnv: fixture.cliEnv })
        expect(retry.exitCode, formatTestDiagnostic('migrate again', retry)).toBe(0)
        await insert('click')
        await insert('heart  beat', { reaches: false })
        await expectDelivered()
      } finally {
        // A migrate the test left mid-way would go on against the dropped database.
        try {
          if (migrate) {
            migrate.kill()
            await migrate.result
          }
        } finally {
          await cleanup(fixture, executor)
        }
      }
    },
    240_000
  )

  test(
    'a query that omits a database keeps reading the session database, and a local IN alias changes in place',
    async () => {
      const fixture = await createFixture('mvq_bind')
      const executor = createLiveExecutor(env)
      const { database } = fixture
      const lookup = `${fixture.database}_lookup`
      const session = env.clickhouseDatabase
      const writeView = (as: string) =>
        writeSchema(fixture, [
          `table(${JSON.stringify(eventsTable(database, [{ name: 'ts', type: 'DateTime' }, { name: 'kind', type: 'String' }]))})`,
          `table(${JSON.stringify(countsTable(database))})`,
          `materializedView(${JSON.stringify(countsView(database, as))})`,
        ])
      const expectCounts = async (expected: Record<string, number>) =>
        expect(await pollUntil(() => targetCounts(executor, database), (counts) => Bun.deepEquals(counts, expected))).toEqual(expected)
      const insert = () =>
        executor.command(`INSERT INTO ${quoteIdent(database)}.events SETTINGS insert_deduplicate = 0 VALUES (now(), 'ours'), (now(), 'theirs')`)
      const joined = (where: string) =>
        `SELECT settings.kind AS kind, count() AS events FROM ${database}.events AS settings, ${lookup} AS l WHERE settings.kind = l.kind${where} GROUP BY kind`
      try {
        await executor.command(`CREATE DATABASE IF NOT EXISTS ${quoteIdent(database)}`)
        for (const [db, kind] of [[session, 'ours'], [database, 'theirs']] as const) {
          await executor.command(`CREATE TABLE ${quoteIdent(db)}.${quoteIdent(lookup)} (kind String) ENGINE = MergeTree ORDER BY kind`)
          await waitForTable(executor, db, lookup)
          await executor.command(`INSERT INTO ${quoteIdent(db)}.${quoteIdent(lookup)} VALUES ('${kind}')`)
        }
        await writeView(joined(''))
        await generateAndMigrate(fixture, 'init', [])
        await insert()
        await expectCounts({ ours: 1 })

        await writeView(joined(" AND settings.kind != ''"))
        expect(plan(fixture).map((op) => op.type)).toEqual(['drop_materialized_view', 'create_materialized_view'])
        await generateAndMigrate(fixture, 'filter', [])
        await insert()
        await expectCounts({ ours: 2 })

        const literal = (kinds: string) =>
          `WITH (${kinds}) AS ${lookup} SELECT kind, count() AS events FROM ${database}.events WHERE kind IN ${lookup} AND position('s' IN kind) > 0 GROUP BY kind`
        await writeView(literal("'theirs', 'x'"))
        await generateAndMigrate(fixture, 'literal', [])
        await insert()
        await expectCounts({ ours: 2, theirs: 1 })

        await writeView(literal("'ours', 'x'"))
        expect(plan(fixture).map((op) => op.type)).toEqual(['alter_materialized_view_modify_query'])
        await generateAndMigrate(fixture, 'alias', [])
        await insert()
        await expectCounts({ ours: 3, theirs: 1 })
      } finally {
        await executor.command(`DROP TABLE IF EXISTS ${quoteIdent(session)}.${quoteIdent(lookup)} SYNC`)
        await cleanup(fixture, executor)
      }
    },
    240_000
  )

  test(
    'recreates the view when its query switches from a dropped column to an added column',
    async () => {
      const fixture = await createFixture('mvq_cols')
      const executor = createLiveExecutor(env)
      const { database } = fixture
      try {
        await writeSchema(fixture, [
          `table(${JSON.stringify(eventsTable(database, [{ name: 'ts', type: 'DateTime' }, { name: 'legacy_kind', type: 'String' }]))})`,
          `table(${JSON.stringify(countsTable(database))})`,
          `materializedView(${JSON.stringify(countsView(database, `SELECT legacy_kind AS kind, count() AS events FROM ${database}.events GROUP BY kind`))})`,
        ])
        await generateAndMigrate(fixture, 'init', [])
        await executor.command(`INSERT INTO ${quoteIdent(database)}.events VALUES (now(), 'click')`)

        await writeSchema(fixture, [
          `table(${JSON.stringify(eventsTable(database, [{ name: 'ts', type: 'DateTime' }, { name: 'kind', type: 'LowCardinality(String)' }]))})`,
          `table(${JSON.stringify(countsTable(database))})`,
          `materializedView(${JSON.stringify(countsView(database, `SELECT kind, count() AS events FROM ${database}.events WHERE kind != 'heartbeat' GROUP BY kind`))})`,
        ])
        expect(plan(fixture).map((op) => op.type)).toEqual([
          'drop_materialized_view',
          'alter_table_add_column',
          'alter_table_drop_column',
          'create_materialized_view',
        ])
        await generateAndMigrate(fixture, 'switch', ['--allow-destructive'])
        await executor.command(`INSERT INTO ${quoteIdent(database)}.events VALUES (now(), 'view'), (now(), 'heartbeat')`)

        const expected = { click: 1, view: 1 }
        const counted = await pollUntil(() => targetCounts(executor, database), (counts) => Bun.deepEquals(counts, expected))
        expect(counted).toEqual(expected)
        expectNoDrift(fixture)
      } finally {
        await cleanup(fixture, executor)
      }
    },
    240_000
  )
})

function eventsTable(database: string, columns: Array<{ name: string; type: string }>) {
  return { database, name: 'events', engine: 'MergeTree()', columns, orderBy: ['ts'] }
}

function countsTable(database: string) {
  return {
    database,
    name: 'counts',
    engine: 'SummingMergeTree()',
    columns: [
      { name: 'kind', type: 'String' },
      { name: 'events', type: 'UInt64' },
    ],
    orderBy: ['kind'],
  }
}

function countsView(database: string, as: string) {
  return { database, name: 'counts_mv', to: { database, name: 'counts' }, as }
}

async function targetCounts(executor: ReturnType<typeof createLiveExecutor>, database: string): Promise<Record<string, number>> {
  const rows = await executor.query<{ kind: string; events: string | number }>(
    `SELECT kind, sum(events) AS events FROM ${quoteIdent(database)}.counts GROUP BY kind`
  )
  return Object.fromEntries(rows.map((row) => [row.kind, Number(row.events)]))
}

async function createFixture(label: string): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), `chkit-${label}-e2e-`))
  const fixture: Fixture = {
    dir,
    configPath: join(dir, 'clickhouse.config.ts'),
    schemaPath: join(dir, 'schema.ts'),
    cliEnv: { CHKIT_JOURNAL_TABLE: createJournalTableName(label), XDG_CONFIG_HOME: join(dir, 'xdg'), CI: '1' },
    database: `${createPrefix(label)}db`,
  }
  const outDir = join(dir, 'chkit')
  const config = {
    schema: fixture.schemaPath,
    outDir,
    migrationsDir: join(outDir, 'migrations'),
    metaDir: join(outDir, 'meta'),
    clickhouse: {
      url: env.clickhouseUrl,
      username: env.clickhouseUser,
      password: env.clickhousePassword,
      database: env.clickhouseDatabase,
    },
  }
  await writeFile(fixture.configPath, `export default ${JSON.stringify(config, null, 2)}\n`, 'utf8')
  return fixture
}

async function writeSchema(fixture: Fixture, definitions: string[]): Promise<void> {
  await writeFile(
    fixture.schemaPath,
    `import { schema, table, materializedView } from '${CORE_ENTRY}'\n\nexport default schema(\n  ${definitions.join(',\n  ')},\n)\n`,
    'utf8'
  )
}

async function generateAndMigrate(fixture: Fixture, name: string, migrateFlags: string[]): Promise<void> {
  const generate = runCli(fixture.dir, ['generate', '--config', fixture.configPath, '--name', name, '--json'], fixture.cliEnv)
  expect(generate.exitCode, formatTestDiagnostic(`generate ${name}`, generate)).toBe(0)
  const migrate = await runCliWithRetry(fixture.dir, ['migrate', '--config', fixture.configPath, '--apply', ...migrateFlags, '--json'], {
    extraEnv: fixture.cliEnv,
  })
  expect(migrate.exitCode, formatTestDiagnostic(`migrate ${name}`, migrate)).toBe(0)
}

function plan(fixture: Fixture): Array<{ type: string; sql: string }> {
  const result = runCli(fixture.dir, ['generate', '--config', fixture.configPath, '--dryrun', '--json'], fixture.cliEnv)
  expect(result.exitCode, formatTestDiagnostic('generate --dryrun', result)).toBe(0)
  const { operations } = JSON.parse(result.stdout) as { operations: Array<{ type: string; sql: string }> }
  return operations.map(({ type, sql }) => ({ type, sql }))
}

function expectNoDrift(fixture: Fixture): void {
  const drift = runCli(fixture.dir, ['drift', '--config', fixture.configPath, '--json'], fixture.cliEnv)
  expect(drift.exitCode, formatTestDiagnostic('drift', drift)).toBe(0)
  const payload = JSON.parse(drift.stdout) as { drifted: boolean; objectDrift: unknown[]; tableDrift: unknown[] }
  expect(payload.objectDrift).toEqual([])
  expect(payload.tableDrift).toEqual([])
  expect(payload.drifted).toBe(false)
}

async function cleanup(fixture: Fixture, executor: ReturnType<typeof createLiveExecutor>): Promise<void> {
  await rm(fixture.dir, { recursive: true, force: true })
  await executor.command(`DROP DATABASE IF EXISTS ${quoteIdent(fixture.database)} SYNC`)
  await executor.command(
    `DROP TABLE IF EXISTS ${quoteIdent(env.clickhouseDatabase)}.${quoteIdent(fixture.cliEnv.CHKIT_JOURNAL_TABLE ?? '')} SYNC`
  )
  await executor.close()
}
