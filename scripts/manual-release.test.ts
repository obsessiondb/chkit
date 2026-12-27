import { expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function releaseFixture(dir: string) {
	const gitEnv = {
		...Object.fromEntries(
			Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
		),
		GIT_CONFIG_GLOBAL: '/dev/null',
		GIT_CONFIG_NOSYSTEM: '1',
	}
	const cwd = join(dir, 'repo')
	const git = (...args: string[]) =>
		execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim()
	const write = (name: string, data: string) =>
		writeFileSync(join(cwd, name), data)
	const push = (message: string) => {
		git('add', '.')
		git('commit', '-qm', message)
		git('push', '-q', 'origin', 'main')
	}
	const prepare = (
		branches: string | string[] = [],
		{ advance = '', stable = false } = {},
	) => {
		const openPrs = (typeof branches === 'string' ? [branches] : branches).map(
			(headRefName, index) => ({
				number: 922 + index,
				headRefName,
				headSha: git('ls-remote', 'origin', `refs/heads/${headRefName}`).split(
					'\t',
				)[0],
				url: 'mock',
			}),
		)
		const output = join(dir, 'output')
		writeFileSync(output, '')
		const result = spawnSync(
			process.execPath,
			[
				join(import.meta.dir, 'manual-release.ts'),
				'prepare',
				stable ? '--stable' : '--auto',
			],
			{
				cwd,
				encoding: 'utf8',
				env: {
					...gitEnv,
					PATH: `${dir}:${import.meta.dir}/../node_modules/.bin:${process.env.PATH}`,
					GITHUB_OUTPUT: output,
					ADVANCE: advance,
					OPEN_PR: openPrs.map((pr) => JSON.stringify(pr)).join('\n'),
				},
			},
		)
		if (result.error) throw result.error
		if (result.status !== 0) throw new Error(result.stdout + result.stderr)
		return readFileSync(output, 'utf8')
	}

	mkdirSync(cwd)
	writeFileSync(
		join(dir, 'gh'),
		`#!/bin/sh
set -e
case "$1 $2" in
  "--version ") ;;
  "api "*)
    if [ -n "$ADVANCE" ]; then
      next=$(git commit-tree HEAD^{tree} -p "origin/$ADVANCE" -m concurrent)
      git push -q origin "$next:refs/heads/$ADVANCE"
    fi
    echo "$OPEN_PR" ;;
  "pr create"|"pr edit")
    echo "$2" >> ../actions
    while [ "$1" != "--body-file" ]; do shift; done
    cp "$2" ../body
    echo mock ;;
  "pr close") echo "$*" >> ../actions ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	)
	git('init', '-qb', 'main')
	git('config', 'user.email', 'test@example.org')
	git('config', 'user.name', 'Test')
	git('init', '--bare', '-q', '../origin')
	git('remote', 'add', 'origin', '../origin')
	mkdirSync(join(cwd, 'packages/cli'), { recursive: true })
	mkdirSync(join(cwd, '.changeset'))
	write('.gitignore', '.tmp/\nnode_modules/\n')
	write(
		'package.json',
		JSON.stringify({
			private: true,
			workspaces: ['packages/*'],
			scripts: {
				changeset: 'changeset',
				'version-packages': 'changeset version',
				'test:clickhouse-versions': 'echo versions >> ../actions',
			},
		}),
	)
	write('packages/cli/package.json', '{"name":"chkit","version":"0.1.0"}')
	write('.changeset/config.json', '{"baseBranch":"main"}')
	push('initial')
	return { git, write, push, prepare }
}

test('automatic beta follows main until merged, including late changesets (#922)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'prepare-beta-'))
	try {
		const { git, write, push, prepare } = releaseFixture(dir)
		expect(prepare()).toBe('')
		expect(git('status', '--porcelain')).toBe('')

		write('.changeset/sync.md', '---\n"chkit": patch\n---\n\nUpdate Sync.\n')
		push('sync')
		expect(prepare('release/v0.1.1')).toBe('')
		const branch = 'release/v0.1.1-beta.0'
		expect(prepare()).toContain(`branch=${branch}`)
		write(
			'.changeset/validate-setting-keys.md',
			'---\n"chkit": patch\n---\n\nValidate setting keys.\n',
		)
		const firstHead = git('rev-parse', `origin/${branch}`)
		push('late change')
		expect(git('show', `${branch}:.changeset/pre.json`)).not.toContain(
			'validate-setting-keys',
		)
		expect(prepare(branch, { advance: 'main' })).toBe('')
		expect(git('rev-parse', `origin/${branch}`)).toBe(firstHead)
		git('merge', '--ff-only', 'origin/main')
		expect(prepare(branch)).toContain(`branch=${branch}`)
		expect(readFileSync(join(dir, 'body'), 'utf8')).toContain(
			'Validate setting keys.',
		)
		expect(git('show', `${branch}:.changeset/pre.json`)).toContain(
			'validate-setting-keys',
		)
		expect(git('show', `${branch}:packages/cli/CHANGELOG.md`)).toContain(
			'Validate setting keys.',
		)

		write('README.md', 'docs only')
		push('docs')
		expect(prepare(branch)).toContain(`branch=${branch}`)
		expect(git('rev-parse', `origin/${branch}^`)).toBe(git('rev-parse', 'main'))
		expect(prepare(branch)).toBe('')
		expect(git('branch', '--show-current')).toBe('main')
		git('merge', '--ff-only', `origin/${branch}`)
		git('push', '-q', 'origin', 'main')
		expect(prepare()).toBe('')
		expect(readFileSync(join(dir, 'actions'), 'utf8')).toBe(
			'create\nedit\nedit\n',
		)
		expect(prepare(undefined, { stable: true })).toContain(
			'branch=release/v0.1.1\n',
		)
		expect(readFileSync(join(dir, 'actions'), 'utf8')).toBe(
			'create\nedit\nedit\nversions\ncreate\n',
		)
		expect(readFileSync(join(dir, 'body'), 'utf8')).toContain('channel: stable')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}, 30000)

test('reverting the last changeset closes only an unchanged beta on current main', () => {
	const dir = mkdtempSync(join(tmpdir(), 'revert-beta-'))
	try {
		const { git, write, push, prepare } = releaseFixture(dir)
		const beta = 'release/v0.1.1-beta.0'
		const stable = 'release/v0.1.1'
		write('.changeset/sync.md', '---\n"chkit": patch\n---\n\nUpdate Sync.\n')
		push('sync')
		expect(prepare()).toContain(`branch=${beta}`)
		git('push', '-q', 'origin', `HEAD:refs/heads/${stable}`)
		git('rm', '.changeset/sync.md')
		push('revert sync')

		const actions = () => readFileSync(join(dir, 'actions'), 'utf8')
		expect(prepare(beta, { advance: 'main' })).toBe('')
		expect(actions()).toBe('create\n')
		git('merge', '--ff-only', 'origin/main')
		expect(prepare(beta, { advance: beta })).toBe('')
		expect(actions()).toBe('create\n')

		const refs = git('ls-remote', 'origin')
		expect(prepare([stable, beta])).toBe('')
		expect(actions()).toBe(
			'create\npr close 923 --comment No pending changesets remain on main.\n',
		)
		expect(git('ls-remote', 'origin')).toBe(refs)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}, 30000)

test('manual stable preparation fails with rerun guidance when main moves', () => {
	const dir = mkdtempSync(join(tmpdir(), 'prepare-stable-'))
	try {
		const { git, write, push, prepare } = releaseFixture(dir)
		write('.changeset/sync.md', '---\n"chkit": patch\n---\n\nUpdate Sync.\n')
		push('sync')
		expect(() => prepare([], { stable: true, advance: 'main' })).toThrow(
			're-run "Release: prepare" with the same channel in Actions',
		)
		expect(git('ls-remote', 'origin', 'refs/heads/release/*')).toBe('')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}, 30000)
