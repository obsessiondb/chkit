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
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

/** What createPrefix and create_prefix return: label, time in ms, and a random number (TypeScript) or 8 hex digits (Python). */
const GENERATED_PREFIX = /^chkit_e2e_\w+_\d{13}_(\d{1,5}|[0-9a-f]{8})_$/

const command = process.argv[2]
if (!command) throw new Error('Usage: with-test-database.ts <shell command>')

const executor = createStatelessLiveExecutor(getLiveEnv())
const fanout = await resolveReplicaFanoutOrThrow(executor)
const everywhere = (table: string) => (fanout ? allReplicas(fanout, table) : table)

const scratch = await mkdtemp(join(tmpdir(), 'chkit-test-run-'))
const prefixFile = join(scratch, 'prefixes')
await writeFile(prefixFile, '')
const runPrefix = createPrefix('run')
const database = `${runPrefix}db`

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
let cancelled = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => {
		cancelled = true
		stopTests()
	})
}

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
	if (cancelled) throw new Error('Cancelled before the tests started')
	child = Bun.spawn(['sh', '-c', command], {
		env: { ...process.env, CLICKHOUSE_DB: database, CHKIT_TEST_PREFIX_FILE: prefixFile },
		stdio: ['inherit', 'inherit', 'inherit'],
		detached: true,
	})
	exitCode = await child.exited
} finally {
	stopTests()
	// Anything but a whole prefix could match objects this run did not create.
	const lines = (await readFile(prefixFile, 'utf8')).replace(/\n$/, '').split('\n')
	const recorded = lines.length === 1 && lines[0] === '' ? [] : lines
	const failures = recorded
		.filter((line) => !GENERATED_PREFIX.test(line))
		.map((line) => `whatever ${JSON.stringify(line)} stands for: not a generated prefix`)
	failures.push(...(await dropEverything([runPrefix, ...recorded.filter((line) => GENERATED_PREFIX.test(line))])))
	await executor.close()
	await rm(scratch, { recursive: true, force: true })
	for (const failure of failures) console.error(`Not cleaned up: ${failure}`)
	if (failures.length > 0) exitCode ||= 1
}
process.exit(exitCode)

/**
 * Drops until no server lists anything: one may still finish a CREATE of a
 * stopped test, apply a DROP late or refuse a request. Returns what failed
 * last when that takes more than a minute.
 */
async function dropEverything(prefixes: string[]): Promise<string[]> {
	const created = `arrayExists(prefix -> startsWith(name, prefix), [${prefixes.map(stringLiteral).join(', ')}])`
	const deadline = Date.now() + 60_000
	const failed = new Map<string, unknown>()
	for (;;) {
		const expired = Date.now() >= deadline
		try {
			const objects = await executor.query<{ kind: 'database' | 'function'; name: string }>(
				`SELECT DISTINCT 'database' AS kind, name FROM ${everywhere('system.databases')} WHERE ${created} ` +
					`UNION ALL SELECT DISTINCT 'function' AS kind, name FROM ${everywhere('system.functions')} WHERE origin = 'SQLUserDefined' AND ${created}`,
			)
			if (objects.length === 0) return []
			if (expired) return objects.map(({ kind, name }) => `${kind} ${name}: ${failed.get(name) ?? 'still listed'}`)
			failed.clear()
			await Promise.all(
				objects.map(async ({ kind, name }) => {
					try {
						if (!prefixes.some((prefix) => GENERATED_PREFIX.test(prefix) && name.startsWith(prefix))) throw new Error('not created by this run')
						if (kind === 'database') await dropDatabase(executor, name)
						else await executor.command(`DROP FUNCTION IF EXISTS ${quoteIdent(name)}`)
					} catch (error) {
						failed.set(name, error)
					}
				}),
			)
		} catch (error) {
			if (expired) return [`could not list what the run created: ${error}`]
		}
		await sleep(500)
	}
}
