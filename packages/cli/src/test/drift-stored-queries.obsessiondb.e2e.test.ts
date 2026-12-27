import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'

import { waitForDDLPropagation } from '@chkit/clickhouse'

import {
	CORE_ENTRY,
	createLiveExecutor,
	createPrefix,
	getLiveEnv,
	quoteIdent,
	runCli,
	runCliWithRetry,
	waitForTable,
} from './e2e-testkit.js'

const UNION =
	'WITH task_capture AS (SELECT number AS id FROM numbers(3)) SELECT id FROM task_capture WHERE id IN (SELECT number FROM numbers(2)) UNION ALL SELECT id FROM task_capture'

/** Migrates a project with scalar WITH, UNION CTE and SQL UDF views, and hands it to `run`. */
async function withStoredQueries(
	run: (project: {
		db: ReturnType<typeof createLiveExecutor>
		database: string
		ai: string
		chkit: (...command: string[]) => ReturnType<typeof runCli>
	}) => Promise<void>,
) {
	const env = getLiveEnv()
	const db = createLiveExecutor(env)
	const database = createPrefix('stored_queries')
	const udf = `${database}classify`
	const dir = await mkdtemp(join(tmpdir(), 'chkit-stored-queries-'))
	const config = join(dir, 'clickhouse.config.ts')
	const ai = `SELECT ${udf}(toString(number), map('lead', 'Qualified')) AS verdict FROM numbers(3)`
	const args = ['--config', config, '--json']
	const chkit = (...command: string[]) => runCli(dir, [...command, ...args])
	try {
		await db.command(`CREATE DATABASE ${quoteIdent(database)}`)
		await db.command(
			`CREATE FUNCTION ${udf} AS (text, categories) -> CAST(tuple(if(length(text) + length(toString(categories)) >= 0, 'unknown', 'unknown'), toFloat64(0)), 'Tuple(category String, confidence Float64)')`,
		)
		await writeFile(
			config,
			`export default ${JSON.stringify({
				schema: join(dir, 'schema.ts'),
				outDir: join(dir, 'chkit'),
				check: { failOnExtraObjects: true },
				clickhouse: {
					url: env.clickhouseUrl,
					username: env.clickhouseUser,
					password: env.clickhousePassword,
					database,
				},
			})}`,
		)
		await writeFile(
			join(dir, 'schema.ts'),
			`import { schema, table, view, materializedView } from '${CORE_ENTRY}'
export default schema(
  ...['sample_source', 'sample_target'].map(name => table({ database: '${database}', name, engine: 'MergeTree()', orderBy: ['item_id'], columns: [{ name: 'item_id', type: 'UInt64' }] })),
  materializedView({ database: '${database}', name: 'sample_filter', to: { database: '${database}', name: 'sample_target' }, as: 'WITH [1, 2] AS picked_items SELECT item_id FROM sample_source WHERE item_id IN picked_items' }),
  view({ database: '${database}', name: 'queue', as: ${JSON.stringify(UNION)} }),
  view({ database: '${database}', name: 'ai', as: ${JSON.stringify(ai)} }),
  table({ database: '${database}', name: 'target', engine: 'MergeTree()', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }] }),
  materializedView({ database: '${database}', name: 'snapshot', to: { database: '${database}', name: 'target' }, refresh: { every: '1 HOUR' }, as: 'SELECT number + sleepEachRow(0.2) AS id FROM numbers(3)' }),
)
`,
		)
		const generated = chkit('generate')
		expect([generated.exitCode, generated.stderr, generated.stdout]).toEqual([
			0,
			expect.any(String),
			expect.any(String),
		])
		const migrate = await runCliWithRetry(dir, [
			'migrate',
			'--execute',
			...args,
		])
		expect([migrate.exitCode, migrate.stderr, migrate.stdout]).toEqual([
			0,
			expect.any(String),
			expect.any(String),
		])
		await run({ db, database, ai, chkit })
	} finally {
		await db.command(`DROP DATABASE IF EXISTS ${quoteIdent(database)} SYNC`)
		await db.command(`DROP FUNCTION IF EXISTS ${udf}`)
		await db.close()
		await rm(dir, { recursive: true, force: true })
	}
}

test('fresh scalar WITH, UNION CTE and SQL UDF views pass strict check; a user table fails it', () =>
	withStoredQueries(async ({ db, database, chkit }) => {
		// Keep a real replacement refresh in flight while the catalog is inspected.
		await db.command(`SYSTEM REFRESH VIEW ${quoteIdent(database)}.snapshot`)
		const strict = chkit('check', '--strict')
		expect([strict.exitCode, strict.stdout, strict.stderr]).toEqual([
			0,
			expect.any(String),
			expect.any(String),
		])
		const drift = JSON.parse(chkit('drift').stdout)
		expect(drift.objectDrift).toEqual([])
		expect(chkit('generate', '--dryrun').exitCode).toBe(0)

		await db.command(
			`CREATE TABLE ${quoteIdent(database)}.${quoteIdent('.tmp.inner_id.user_table')} (id UInt64) ENGINE=Memory`,
		)
		await waitForTable(db, database, '.tmp.inner_id.user_table')
		expect(chkit('check', '--strict').exitCode).toBe(1)
		const extra = JSON.parse(chkit('drift').stdout)
		expect(extra.objectDrift).toContainEqual(
			expect.objectContaining({
				code: 'extra_object',
				object: `table:${database}..tmp.inner_id.user_table`,
			}),
		)
		expect(
			await db.query(
				`SELECT name FROM system.tables WHERE database='${database}' AND name='_chkit_drift_syntax'`,
			),
		).toEqual([])
	}), 180_000)

test('drift reports every semantic change of a stored query', () =>
	withStoredQueries(async ({ db, database, ai, chkit }) => {
		// ObsessionDB has applied CREATE OR REPLACE VIEW on one server only (#394).
		const replaceView = async (name: string, query: string) => {
			const view = `${quoteIdent(database)}.${name}`
			const key = `view:${database}.${name}`
			await db.command(`DROP VIEW ${view} SYNC`)
			await waitForDDLPropagation(db, 'drop_view', key)
			await db.command(`CREATE VIEW ${view} AS ${query}`)
			await waitForDDLPropagation(db, 'create_view', key)
		}
		const expectQueryMismatch = (...names: string[]) => {
			const { objectDrift } = JSON.parse(chkit('drift').stdout)
			for (const name of names) {
				expect(objectDrift).toContainEqual(
					expect.objectContaining({ object: `${database}.${name}`, code: 'query_mismatch' }),
				)
			}
		}
		await replaceView('queue', UNION.replace('numbers(3)', 'numbers(4)'))
		await replaceView('ai', ai.replace('Qualified', 'Unqualified'))
		expectQueryMismatch('queue', 'ai')
		expect(chkit('check', '--strict').exitCode).toBe(1)

		await replaceView('queue', UNION.replace('UNION ALL', 'UNION DISTINCT'))
		await replaceView('ai', ai.replace('toString(number)', "concat('other', toString(number))"))
		expectQueryMismatch('queue', 'ai')

		for (const changed of [
			UNION.replace('UNION ALL SELECT id', 'UNION ALL SELECT id + 1 AS id'),
			UNION.replace(
				'UNION ALL SELECT',
				'UNION ALL WITH task_capture AS (SELECT toUInt64(8) AS id) SELECT',
			),
		]) {
			await replaceView('queue', changed)
			expectQueryMismatch('queue')
		}

		// Recreated unchanged, neither view drifts: the mismatches above come from the queries.
		await replaceView('queue', UNION)
		await replaceView('ai', ai)
		expect(JSON.parse(chkit('drift').stdout).objectDrift).toEqual([])
	}), 180_000)
