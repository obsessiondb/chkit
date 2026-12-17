import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('automatic beta follows main until merged, including late changesets (#922)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'prepare-beta-'))
	const cwd = join(dir, 'repo')
	const git = (...args: string[]) =>
		execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
	const write = (name: string, data: string) =>
		writeFileSync(join(cwd, name), data)
	const push = (message: string) => {
		git('add', '.')
		git('commit', '-qm', message)
		git('push', '-q', 'origin', 'main')
	}
	const prepare = (
		headRefName?: string,
		{ advanceMain = false, stable = false } = {},
	) => {
		const output = join(dir, 'output')
		writeFileSync(output, '')
		execFileSync(
			process.execPath,
			[
				join(import.meta.dir, 'manual-release.ts'),
				'prepare',
				stable ? '--stable' : '--auto',
			],
			{
				cwd,
				stdio: 'pipe',
				env: {
					...process.env,
					PATH: `${dir}:${import.meta.dir}/../node_modules/.bin:${process.env.PATH}`,
					GITHUB_OUTPUT: output,
					ADVANCE_MAIN: String(advanceMain),
					OPEN_PR: headRefName
						? JSON.stringify({ number: 922, headRefName, url: 'mock' })
						: '',
				},
			},
		)
		return readFileSync(output, 'utf8')
	}

	try {
		mkdirSync(cwd)
		writeFileSync(
			join(dir, 'gh'),
			`#!/bin/sh
case "$1 $2" in
  "--version ") ;;
  "api "*)
    if [ "$ADVANCE_MAIN" = true ]; then
      next=$(git commit-tree HEAD^{tree} -p HEAD -m concurrent)
      git push -q origin "$next:refs/heads/main" || exit 1
    fi
    echo "$OPEN_PR" ;;
  "pr create"|"pr edit") echo "$2" >> ../actions; cp .tmp/release-pr-*.md ../body; echo mock ;;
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
				},
			}),
		)
		write('packages/cli/package.json', '{"name":"chkit","version":"0.1.0"}')
		write('.changeset/config.json', '{"baseBranch":"main"}')
		push('initial')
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
		expect(prepare(branch, { advanceMain: true })).toBe('')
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
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}, 30000)
