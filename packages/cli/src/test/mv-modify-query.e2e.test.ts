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
const session = env.clickhouseDatabase
interface TableShape {
  name: string
  engine: string
  columns: Record<string, string>
  orderBy: string[]
}

const counts: TableShape = { name: 'counts', engine: 'SummingMergeTree()', columns: { kind: 'String', events: 'UInt64' }, orderBy: ['kind'] }

/** A project with an `events` table that one materialized view reads, in a database of its own. */
async function withProject(label: string, run: (project: Awaited<ReturnType<typeof createProject>>) => Promise<void>): Promise<void> {
  const project = await createProject(label)
  const { dir, database, journal, executor } = project
  try {
    await run(project)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await executor.command(`DROP DATABASE IF EXISTS ${quoteIdent(database)} SYNC`)
    await executor.command(`DROP TABLE IF EXISTS ${journal} SYNC`)
    await executor.close()
  }
}

async function createProject(label: string) {
  const dir = await mkdtemp(join(tmpdir(), `chkit-${label}-e2e-`))
  const database = `${createPrefix(label)}db`
  const journalTable = createJournalTableName(label)
  const cliEnv = { CHKIT_JOURNAL_TABLE: journalTable, XDG_CONFIG_HOME: join(dir, 'xdg'), CI: '1' }
  const executor = createLiveExecutor(env)
  const configPath = join(dir, 'clickhouse.config.ts')
  const outDir = join(dir, 'chkit')
  await writeFile(configPath, `export default ${JSON.stringify({
    schema: join(dir, 'schema.ts'), outDir, migrationsDir: join(outDir, 'migrations'), metaDir: join(outDir, 'meta'),
    clickhouse: { url: env.clickhouseUrl, username: env.clickhouseUser, password: env.clickhousePassword, database: session },
  })}\n`)

  const run = (command: string, ...flags: string[]) => {
    const result = runCli(dir, [command, '--config', configPath, ...flags, '--json'], cliEnv)
    expect(result.exitCode, formatTestDiagnostic(`${command} ${flags.join(' ')}`, result)).toBe(0)
    return JSON.parse(result.stdout)
  }
  const migrateArgs = ['migrate', '--config', configPath, '--apply', '--json']
  const apply = async (...flags: string[]) => {
    const migrate = await runCliWithRetry(dir, [...migrateArgs, ...flags], { extraEnv: cliEnv })
    expect(migrate.exitCode, formatTestDiagnostic('migrate', migrate)).toBe(0)
  }
  return {
    dir, database, executor, apply,
    events: `${quoteIdent(database)}.events`,
    journal: `${quoteIdent(session)}.${quoteIdent(journalTable)}`,
    async writeSchema(eventColumns: Record<string, string>, as: string, target = counts) {
      const table = ({ columns, ...rest }: TableShape) =>
        `table(${JSON.stringify({ database, ...rest, columns: Object.entries(columns).map(([name, type]) => ({ name, type })) })})`
      const view = { database, name: `${target.name}_mv`, to: { database, name: target.name }, as }
      await writeFile(join(dir, 'schema.ts'), `import { schema, table, materializedView } from '${CORE_ENTRY}'
export default schema(${table({ name: 'events', engine: 'MergeTree()', columns: eventColumns, orderBy: ['ts'] })}, ${table(target)}, materializedView(${JSON.stringify(view)}))\n`)
    },
    generate: (name: string) => run('generate', '--name', name),
    startMigrate: () => startCli(dir, migrateArgs, cliEnv),
    async migrate(name: string, ...flags: string[]) {
      run('generate', '--name', name)
      await apply(...flags)
    },
    plan: (): Array<{ type: string; sql: string }> =>
      run('generate', '--dryrun').operations.map(({ type, sql }: { type: string; sql: string }) => ({ type, sql })),
    planTypes(): string[] {
      return this.plan().map((op) => op.type)
    },
    expectNoDrift: () => expect(run('drift')).toMatchObject({ drifted: false, objectDrift: [], tableDrift: [] }),
    async insertKinds(...kinds: string[]) {
      // Replicated and Shared tables drop an insert whose block repeats an earlier one.
      await executor.command(`INSERT INTO ${this.events} SETTINGS insert_deduplicate = 0 VALUES ${kinds.map((kind) => `(now(), '${kind}')`).join(', ')}`)
    },
    async expectCounts(expected: Record<string, number>) {
      const read = async () => {
        const rows = await executor.query<{ kind: string; events: string | number }>(
          `SELECT kind, sum(events) AS events FROM ${quoteIdent(database)}.counts GROUP BY kind`
        )
        return Object.fromEntries(rows.map((row) => [row.kind, Number(row.events)]))
      }
      expect(await pollUntil(read, (found) => Bun.deepEquals(found, expected))).toEqual(expected)
    },
  }
}

describe('materialized view query change e2e (#760)', () => {
  test('a query-only change delivers every row once while migrate runs, and again after a lost journal', () =>
    withProject('mvq_live', async (project) => {
      const { database, executor } = project
      const row = { id: 'UUID', kind: 'String' }
      const delivered = { name: 'delivered', engine: 'MergeTree()', columns: row, orderBy: ['id'] }
      const query = `SELECT id, kind FROM ${database}.events`
      const expected: string[] = []
      // Every insert holds one new row and one duplicate pair. Shared tables
      // drop an insert whose block repeats an earlier one, so that is off.
      const insert = async (kind: string, { reaches = true, client = executor } = {}) => {
        const [single, twice] = [randomUUID(), randomUUID()]
        const rows = [single, twice, twice]
        await client.command(
          `INSERT INTO ${project.events} SETTINGS async_insert = 0, insert_deduplicate = 0 VALUES ${rows.map((id) => `(now(), '${id}', '${kind}')`).join(', ')}`
        )
        if (reaches) expected.push(...rows.map((id) => `${id} ${kind}`))
      }
      const expectDelivered = async () => {
        const read = async () => {
          const rows = await executor.query<{ row: string }>(`SELECT concat(toString(id), ' ', kind) AS row FROM ${quoteIdent(database)}.delivered`)
          return rows.map((found) => found.row).sort()
        }
        const wanted = expected.toSorted()
        expect(await pollUntil(read, (found) => Bun.deepEquals(found, wanted))).toEqual(wanted)
      }

      await project.writeSchema({ ts: 'DateTime', ...row }, query, delivered)
      await project.migrate('init')
      await insert('click')
      await insert('heart  beat')

      // Only the kind with two spaces is filtered out.
      const changed = `${query} WHERE kind != 'heart  beat'`
      await project.writeSchema({ ts: 'DateTime', ...row }, changed, delivered)
      expect(project.plan()).toEqual([
        { type: 'alter_materialized_view_modify_query', sql: `ALTER TABLE ${database}.delivered_mv MODIFY QUERY\n${changed};` },
      ])
      project.generate('filter')

      const before = expected.length
      const migrate = project.startMigrate()
      try {
        let finished = false
        const outcome = migrate.result.finally(() => {
          finished = true
        })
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
      } finally {
        // A migrate the test left mid-way would go on against the dropped database.
        migrate.kill()
        await migrate.result
      }
      expect(expected.length).toBeGreaterThan(before)
      await insert('heart beat')
      await insert('heart  beat', { reaches: false })
      await expectDelivered()
      project.expectNoDrift()

      // A retry that no longer knows what ran applies the statement again.
      await executor.command(`TRUNCATE TABLE ${project.journal}`)
      await project.apply()
      await insert('click')
      await insert('heart  beat', { reaches: false })
      await expectDelivered()
    }), 240_000)

  test('a query that omits a database keeps reading the session database, and a local IN alias changes in place', () =>
    withProject('mvq_bind', async (project) => {
      const { database, executor } = project
      const lookup = `${database}_lookup`
      const writeQuery = (as: string) => project.writeSchema({ ts: 'DateTime', kind: 'String' }, as)
      const joined = (where: string) =>
        `SELECT settings.kind AS kind, count() AS events FROM ${database}.events AS settings, ${lookup} AS l WHERE settings.kind = l.kind${where} GROUP BY kind`
      const literal = (kinds: string) =>
        `WITH (${kinds}) AS ${lookup} SELECT kind, count() AS events FROM ${database}.events WHERE kind IN ${lookup} AND position('s' IN kind) > 0 GROUP BY kind`
      const migrateAndCount = async (name: string, expected: Record<string, number>) => {
        await project.migrate(name)
        await project.insertKinds('ours', 'theirs')
        await project.expectCounts(expected)
      }
      try {
        await executor.command(`CREATE DATABASE IF NOT EXISTS ${quoteIdent(database)}`)
        for (const [db, kind] of [[session, 'ours'], [database, 'theirs']] as const) {
          await executor.command(`CREATE TABLE ${quoteIdent(db)}.${quoteIdent(lookup)} (kind String) ENGINE = MergeTree ORDER BY kind`)
          await waitForTable(executor, db, lookup)
          await executor.command(`INSERT INTO ${quoteIdent(db)}.${quoteIdent(lookup)} VALUES ('${kind}')`)
        }
        await writeQuery(joined(''))
        await migrateAndCount('init', { ours: 1 })

        await writeQuery(joined(" AND settings.kind != ''"))
        expect(project.planTypes()).toEqual(['drop_materialized_view', 'create_materialized_view'])
        await migrateAndCount('filter', { ours: 2 })

        await writeQuery(literal("'theirs', 'x'"))
        await migrateAndCount('literal', { ours: 2, theirs: 1 })

        await writeQuery(literal("'ours', 'x'"))
        expect(project.planTypes()).toEqual(['alter_materialized_view_modify_query'])
        await migrateAndCount('alias', { ours: 3, theirs: 1 })
      } finally {
        await executor.command(`DROP TABLE IF EXISTS ${quoteIdent(session)}.${quoteIdent(lookup)} SYNC`)
      }
    }), 240_000)

  test('recreates the view when its query switches from a dropped column to an added column', () =>
    withProject('mvq_cols', async (project) => {
      const { database } = project
      await project.writeSchema(
        { ts: 'DateTime', legacy_kind: 'String' },
        `SELECT legacy_kind AS kind, count() AS events FROM ${database}.events GROUP BY kind`
      )
      await project.migrate('init')
      await project.insertKinds('click')

      await project.writeSchema(
        { ts: 'DateTime', kind: 'LowCardinality(String)' },
        `SELECT kind, count() AS events FROM ${database}.events WHERE kind != 'heartbeat' GROUP BY kind`
      )
      expect(project.planTypes()).toEqual([
        'drop_materialized_view',
        'alter_table_add_column',
        'alter_table_drop_column',
        'create_materialized_view',
      ])
      await project.migrate('switch', '--allow-destructive')
      await project.insertKinds('view', 'heartbeat')
      await project.expectCounts({ click: 1, view: 1 })
      project.expectNoDrift()
    }), 240_000)
})
