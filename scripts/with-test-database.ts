#!/usr/bin/env bun
/**
 * Runs a test command in a database of its own on the target of getLiveEnv,
 * then drops everything the run created: that database, and each database and
 * SQL function whose name starts with a prefix this run's createPrefix or
 * create_prefix handed out. It is the parent of the test process, so it also
 * cleans up after a test that timed out or a worker that died, whose own
 * teardown never ran.
 *
 *   bun --conditions=source scripts/with-test-database.ts '<shell command>'
 */
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import {
	createPrefix,
	createStatelessLiveExecutor,
	dropDatabase,
	getLiveEnv,
	pollUntil,
	quoteIdent,
} from '../packages/clickhouse/src/e2e-testkit.ts'
import {
	allReplicas,
	resolveReplicaFanoutOrThrow,
	stringLiteral,
} from '../packages/clickhouse/src/replicas.ts'

const command = process.argv[2]
if (!command) throw new Error('Usage: with-test-database.ts <shell command>')

const executor = createStatelessLiveExecutor(getLiveEnv())
const fanout = await resolveReplicaFanoutOrThrow(executor)
const everywhere = (table: string) => (fanout ? allReplicas(fanout, table) : table)

const scratch = await mkdtemp(join(tmpdir(), 'chkit-test-run-'))
const prefixFile = join(scratch, 'prefixes')
const database = `${createPrefix('run')}db`
await appendFile(prefixFile, `${database}\n`)

let child: Bun.Subprocess | undefined
let exitCode = 1
// The command and all it starts are one process group, so none of it outlives
// the command and creates more. A cancelled run stops it, then cleans up.
const stopTests = () => {
	try {
		if (child) process.kill(-child.pid, 'SIGKILL')
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
	}
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stopTests)

try {
	await executor.command(`CREATE DATABASE ${quoteIdent(database)}`)
	const replicas = fanout?.replicas ?? 1
	const listed = await pollUntil(
		async () => {
			const [row] = await executor.query<{ n: number | string }>(
				`SELECT count() AS n FROM ${everywhere('system.databases')} WHERE name = ${stringLiteral(database)}`,
			)
			return Number(row?.n ?? 0)
		},
		(n) => n >= replicas,
	)
	if (listed < replicas) throw new Error(`${database} is on ${listed} of ${replicas} servers`)
	child = Bun.spawn(['sh', '-c', command], {
		env: { ...process.env, CLICKHOUSE_DB: database, CHKIT_TEST_PREFIX_FILE: prefixFile },
		stdio: ['inherit', 'inherit', 'inherit'],
		detached: true,
	})
	exitCode = await child.exited
} finally {
	stopTests()
	const failures = await dropEverything()
	await executor.close()
	await rm(scratch, { recursive: true, force: true })
	for (const failure of failures) console.error(`Not cleaned up: ${failure}`)
	if (failures.length > 0) exitCode ||= 1
}
process.exit(exitCode)

/** Drops until no server lists anything: one may still finish a CREATE of a stopped test, or apply a DROP late. */
async function dropEverything(): Promise<string[]> {
	const prefixes = (await readFile(prefixFile, 'utf8')).trim().split('\n')
	const created = `arrayExists(prefix -> startsWith(name, prefix), [${prefixes.map(stringLiteral).join(', ')}])`
	const deadline = Date.now() + 60_000
	for (;;) {
		const objects = await executor.query<{ kind: 'database' | 'function'; name: string }>(
			`SELECT DISTINCT 'database' AS kind, name FROM ${everywhere('system.databases')} WHERE ${created} ` +
				`UNION ALL SELECT DISTINCT 'function' AS kind, name FROM ${everywhere('system.functions')} WHERE origin = 'SQLUserDefined' AND ${created}`,
		)
		if (objects.length === 0) return []
		if (Date.now() >= deadline) return objects.map(({ kind, name }) => `${kind} ${name} is still listed`)
		const drops = await Promise.allSettled(
			objects.map(async ({ kind, name }) => {
				if (kind === 'database') await dropDatabase(executor, name)
				else await executor.command(`DROP FUNCTION IF EXISTS ${quoteIdent(name)}`)
			}),
		)
		const failures = drops.flatMap((drop, i) =>
			drop.status === 'rejected' ? [`${objects[i]?.kind} ${objects[i]?.name}: ${drop.reason}`] : [],
		)
		if (failures.length > 0) return failures
		await sleep(500)
	}
}
