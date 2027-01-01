#!/usr/bin/env bun
import { readFileSync } from 'node:fs'
import { open, readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

if (process.env.CHKIT_TEST_STACK?.trim() === 'external') {
	console.log('CHKIT_TEST_STACK=external: using the servers already running here.')
	process.exit(0)
}

const root = resolve(import.meta.dir, '..')
const compose = [
	'docker',
	'compose',
	'-f',
	`${root}/test/infra/docker-compose.yml`,
]
const options = { cwd: root, stdout: 'inherit', stderr: 'inherit' } as const
const lockPath = join(
	tmpdir(),
	`chkit-test-stack-${process.env.CHKIT_TEST_PORT?.trim() || '8123'}.lock`,
)

await acquireLock()
const exitCode = await ensureStack()
await unlink(lockPath).catch(() => {})
process.exit(exitCode)

async function ensureStack(): Promise<number> {
	const outdated = outdatedServices()
	if (outdated.length > 0) {
		const up = await startStack(outdated)
		if (up !== 0) return up
	}
	const stale = servicesWithStaleMounts()
	if (stale.length === 0) return 0
	console.log(
		`The files mounted into ${stale.join(', ')} changed or went missing since the stack started; recreating it.`,
	)
	return await startStack(stale)
}

/** `compose ps` prints an array or one object per line, depending on its version. */
function outdatedServices(): string[] {
	const names = ['clickhouse', 'kafka']
	const hashes = Bun.spawnSync([...compose, 'config', '--hash', '*'], {
		cwd: root,
	})
	const ps = Bun.spawnSync([...compose, 'ps', '--format', 'json'], {
		cwd: root,
	})
	if (hashes.exitCode !== 0 || ps.exitCode !== 0) return names
	const wanted = new Map(
		hashes.stdout
			.toString()
			.trim()
			.split('\n')
			.map((line) => line.split(' ') as [string, string]),
	)
	const output = ps.stdout.toString().trim()
	const services: Array<{ Service: string; Health: string; Labels: string }> =
		output.startsWith('[')
			? JSON.parse(output)
			: output
					.split('\n')
					.filter(Boolean)
					.map((line) => JSON.parse(line))
	return names.filter((name) => {
		const service = services.find((candidate) => candidate.Service === name)
		return !(
			service?.Health === 'healthy' &&
			service.Labels.split(',').includes(
				`com.docker.compose.config-hash=${wanted.get(name)}`,
			)
		)
	})
}

/** A single-file bind mount follows the inode, and git replaces a file it changes, so the container keeps the old file. */
function servicesWithStaleMounts(): string[] {
	const config = Bun.spawnSync([...compose, 'config', '--format', 'json'], {
		cwd: root,
	})
	const services: Record<
		string,
		{ volumes?: Array<{ type: string; source: string; target: string }> }
	> = JSON.parse(config.stdout.toString()).services
	return Object.entries(services)
		.filter(([name, service]) => {
			const binds = (service.volumes ?? []).filter(
				(volume) => volume.type === 'bind',
			)
			if (binds.length === 0) return false
			const mounted = Bun.spawnSync(
				[
					...compose,
					'exec',
					'-T',
					name,
					'sh',
					'-c',
					'cat "$@" || exit 97',
					'sh',
					...binds.map((b) => b.target),
				],
				{ cwd: root },
			)
			if (mounted.exitCode === 97) return true
			if (mounted.exitCode !== 0) {
				console.warn(
					`Could not read the files mounted into ${name}; leaving it as it is.\n${mounted.stderr.toString()}`,
				)
				return false
			}
			const wanted = Buffer.concat(binds.map((b) => readFileSync(b.source)))
			return !wanted.equals(mounted.stdout)
		})
		.map(([name]) => name)
}

/** The data volumes go too: an older ClickHouse cannot read what a newer one wrote. */
async function startStack(services: string[]): Promise<number> {
	await Bun.spawn([...compose, 'rm', '-fsv', ...services], options).exited
	const up = await Bun.spawn(
		[...compose, 'up', '-d', '--wait', ...services],
		options,
	).exited
	if (up !== 0) return up
	// A fresh server creates system.query_log only on its first flush, seconds after it is healthy.
	return await Bun.spawn(
		[
			...compose,
			'exec',
			'-T',
			'clickhouse',
			'clickhouse-client',
			'--password',
			'chkit-ci',
			'--query',
			'SYSTEM FLUSH LOGS',
		],
		options,
	).exited
}

async function acquireLock(): Promise<void> {
	for (;;) {
		try {
			const file = await open(lockPath, 'wx')
			await file.writeFile(String(process.pid))
			await file.close()
			return
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
		}
		const owner = Number(await readFile(lockPath, 'utf8').catch(() => ''))
		if (owner > 0 && !isAlive(owner)) {
			await unlink(lockPath).catch(() => {})
			continue
		}
		await Bun.sleep(200)
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM'
	}
}
