#!/usr/bin/env bun
import { spawnSync } from 'node:child_process'
import {
	appendFileSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
	writeSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import process, { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import {
	buildWorkspaceVersions,
	readWorkspacePackages,
	resolveWorkspaceDeps,
	type WorkspacePackage,
} from './workspace-deps'

type ReleaseArgs =
	| { command: 'prepare'; stable: boolean; auto: boolean }
	| { command: 'publish'; dryRun: boolean; ci: boolean }
	| { command: 'detect' }

type PrepareArgs = Extract<ReleaseArgs, { command: 'prepare' }>
type PublishArgs = Extract<ReleaseArgs, { command: 'publish' }>

type CommandResult = {
	stdout: string
	stderr: string
}

type PreState = {
	mode?: string
	tag?: string
	changesets?: string[]
}

type ReleasedPackage = {
	name: string
	version: string
}

type ChangelogEntry = {
	rank: number
	text: string
	packages: string[]
}

const TMP_DIR = resolve('.tmp')
const LOG_FILE = resolve(TMP_DIR, `release-${Date.now()}.log`)
const CHANGESET_DIR = resolve('.changeset')
const PRE_FILE = resolve(CHANGESET_DIR, 'pre.json')
const BETA_TAG = 'beta'
const DOCUMENTED_INSTALL_TAG = 'latest'
const RELEASE_BRANCH_PREFIX = 'release/v'
const CHANGE_HEADINGS = ['Major Changes', 'Minor Changes', 'Patch Changes']
// GitHub rejects PR bodies over 65,536 characters.
const MAX_PR_NOTES_LENGTH = 60_000

export async function main(): Promise<void> {
	mkdirSync(TMP_DIR, { recursive: true })
	logLine(`Release log: ${LOG_FILE}`)

	const args = parseArgs(process.argv.slice(2))
	switch (args.command) {
		case 'prepare':
			prepareRelease(args)
			return
		case 'publish':
			await publishRelease(args)
			return
		case 'detect':
			detectRelease()
			return
	}
}

function prepareRelease({ stable, auto }: PrepareArgs): void {
	ensureTools(['bun', 'git', 'gh', 'changeset'])
	ensureOnMainBranch()
	ensureCleanWorkingTree()
	const baseSha = gitHead()
	if (!mainIsCurrent(baseSha, auto)) return

	if (stable) runCommand('bun', ['run', 'test:clickhouse-versions'])

	const openPrs = listReleasePullRequests()
	if (auto && listUnreleasedChangesets().length === 0) {
		logLine('No pending changesets.')
		for (const pr of openPrs.filter(isBetaReleasePr)) {
			closeStaleBeta(pr, baseSha)
		}
		return
	}
	if (auto && openPrs.some((pr) => !isBetaReleasePr(pr))) {
		logLine('Leaving the open stable release for an admin.')
		return
	}

	const graduating = stable && getPreState() !== null
	if (stable) {
		exitPrereleaseModeForStable()
	} else {
		ensureBetaPrereleaseMode()
	}

	const unreleased = listUnreleasedChangesets()
	if (unreleased.length === 0 && !graduating) {
		fail('Nothing to release: no unreleased changesets in .changeset/.')
	}
	assertNoMajorChangesets()

	logLine(`Versioning ${unreleased.length} unreleased changeset(s)...`)
	runCommand('bun', ['run', 'version-packages'])

	// `changeset version` leaves the lockfile stale, and CI's `bun install --frozen-lockfile` would then reject it.
	runCommand('bun', ['install', '--lockfile-only'])

	const version = readReleaseVersion()
	if (stable && isPrerelease(version)) {
		fail(
			`Stable release aborted: versions are still at ${version}. Exiting ` +
				'changesets pre mode did not graduate them; check .changeset/pre.json.',
		)
	}

	if (auto && !version.includes('-beta.')) fail('Expected a beta version.')
	const branch = `${RELEASE_BRANCH_PREFIX}${version}`
	runCommand('git', ['checkout', '-B', branch])
	runCommand('git', ['add', '-A'])
	runCommand('git', ['commit', '-m', `release: v${version}`])
	const body = renderReleasePrBody(version, baseSha)
	const prepared = gitHead()
	runCommand('git', ['checkout', 'main'])

	const ref = `refs/heads/${branch}`
	const previous = runCommand('git', ['ls-remote', 'origin', ref]).stdout.split(
		'\t',
	)[0]
	const existing = openPrs.find((pr) => pr.headRefName === branch)
	if (auto && existing && previous && openPrs.length === 1) {
		runCommand('git', ['fetch', 'origin', ref])
		const parentAndTree = (commit: string) =>
			runCommand('git', ['log', '-1', '--format=%P %T', commit]).stdout.trim()
		if (parentAndTree('FETCH_HEAD') === parentAndTree(prepared)) {
			logLine(`Already prepared: ${existing.url}`)
			return
		}
	}

	if (!mainIsCurrent(baseSha, auto)) return
	runCommand('git', [
		'push',
		`--force-with-lease=${ref}:${previous}`,
		'origin',
		`${prepared}:${ref}`,
	])

	const prUrl = upsertReleasePullRequest({ branch, version, body, openPrs })

	writeGithubOutput({ branch, version, pr: prUrl })
	logLine(`Release PR ready: ${prUrl}`)
}

type ReleasePr = {
	number: number
	headRefName: string
	headSha: string
	url: string
}

function isBetaReleasePr(pr: ReleasePr): boolean {
	return /^release\/v\d+\.\d+\.\d+-beta\.\d+$/.test(pr.headRefName)
}

function closeStaleBeta(pr: ReleasePr, baseSha: string): void {
	const ref = `refs/heads/${pr.headRefName}`
	const refs = runCommand('git', [
		'ls-remote',
		'origin',
		'refs/heads/main',
		ref,
	]).stdout.split('\n')
	if (
		!refs.includes(`${baseSha}\trefs/heads/main`) ||
		!refs.includes(`${pr.headSha}\t${ref}`)
	) {
		logLine(`Main or the release branch changed. Leaving ${pr.url} alone.`)
		return
	}
	runCommand('gh', [
		'pr',
		'close',
		String(pr.number),
		'--comment',
		'No pending changesets remain on main.',
	])
}

function listReleasePullRequests(): ReleasePr[] {
	const result = runCommand('gh', [
		'api',
		'repos/{owner}/{repo}/pulls?state=open&base=main&per_page=100',
		'--paginate',
		'--jq',
		'.[] | select(.head.repo.id == .base.repo.id) | {number, headRefName: .head.ref, headSha: .head.sha, url: .html_url}',
	]).stdout.trim()
	if (!result) return []
	return result
		.split('\n')
		.map((line): ReleasePr => JSON.parse(line))
		.filter((pr) => pr.headRefName.startsWith(RELEASE_BRANCH_PREFIX))
}

function upsertReleasePullRequest({
	branch,
	version,
	body,
	openPrs,
}: {
	branch: string
	version: string
	body: string
	openPrs: ReleasePr[]
}): string {
	const title = `release: v${version}`
	const bodyFile = resolve(TMP_DIR, `release-pr-${version}.md`)
	writeFileSync(bodyFile, body)

	const existing = openPrs.find((pr) => pr.headRefName === branch)
	let url: string
	if (existing) {
		runCommand('gh', [
			'pr',
			'edit',
			String(existing.number),
			'--title',
			title,
			'--body-file',
			bodyFile,
		])
		url = existing.url
	} else {
		url = runCommand('gh', [
			'pr',
			'create',
			'--base',
			'main',
			'--head',
			branch,
			'--title',
			title,
			'--body-file',
			bodyFile,
		]).stdout.trim()
	}

	for (const pr of openPrs) {
		if (pr.headRefName === branch) continue
		runCommand('gh', [
			'pr',
			'close',
			String(pr.number),
			'--comment',
			`Superseded by ${url}.`,
			'--delete-branch',
		])
	}

	return url
}

function renderReleasePrBody(version: string, baseSha: string): string {
	const channel = isPrerelease(version)
		? `beta (\`${BETA_TAG}\`, with \`${DOCUMENTED_INSTALL_TAG}\` moved onto it)`
		: `stable (\`${DOCUMENTED_INSTALL_TAG}\`)`

	let notes = buildReleaseNotes(version)
	if (notes.length > MAX_PR_NOTES_LENGTH) {
		notes = `${notes.slice(0, MAX_PR_NOTES_LENGTH)}\n\n…truncated; see the packages' CHANGELOG.md files.`
	}

	return [
		`Release **v${version}**, channel: ${channel}.`,
		'',
		`Prepared from \`main\` at ${baseSha}. Merging this PR publishes every package to npm, then tags \`v${version}\` and creates the GitHub release.`,
		'',
		isPrerelease(version)
			? '> Wait for automatic refresh and a passing **verify** on the latest main before merging.'
			: '> If main moves, run **Release: prepare** with **stable** again before merging.',
		'',
		'## Changes',
		'',
		notes,
		'',
	].join('\n')
}

async function publishRelease({ dryRun, ci }: PublishArgs): Promise<void> {
	ensureTools(['bun', 'git', 'npm', 'gh'])
	ensureOnMainBranch()
	// `npm whoami` has no logged-in user under OIDC.
	if (!ci && !dryRun) {
		ensureNpmAuth()
	}

	const version = readReleaseVersion()
	const stable = !isPrerelease(version)
	logLine(`Releasing v${version} (${stable ? 'stable' : 'beta'} channel)...`)

	const packages = readWorkspacePackages().filter(({ pkg }) => !pkg.private)
	const unpublished = packages.filter(
		({ pkg }) => pkg.name && !isVersionPublished(pkg.name, version),
	)

	if (unpublished.length > 0) {
		assertNoUnreleasedChangesets(version)
		assertNoMajorChangesets()

		runQualityGates()
		runReleaseGuards()
	} else {
		logLine(
			`Every package is already on npm at ${version}; finishing dist-tags and the GitHub release.`,
		)
	}

	const otp = ci || dryRun ? undefined : await promptForOtp()
	const released = publishWorkspacePackages({
		packages,
		version,
		stable,
		ci,
		dryRun,
		otp,
	})

	if (!stable) {
		syncDocumentedInstallDistTags(released, { dryRun, otp })
	}

	createGithubRelease(version, { stable, dryRun })

	logLine(
		dryRun
			? 'Dry-run complete. Release rehearsed; nothing published.'
			: `Released v${version}.`,
	)
}

type PublishOptions = {
	packages: WorkspacePackage[]
	version: string
	stable: boolean
	ci: boolean
	dryRun: boolean
	otp?: string
}

function publishWorkspacePackages({
	packages,
	version,
	stable,
	ci,
	dryRun,
	otp,
}: PublishOptions): ReleasedPackage[] {
	const publishTag = stable ? DOCUMENTED_INSTALL_TAG : BETA_TAG
	const workspaceVersions = buildWorkspaceVersions(readWorkspacePackages())
	const released: ReleasedPackage[] = []
	let published = 0

	for (const { dir, pkgJsonPath, pkg } of packages) {
		if (!pkg.name) continue
		released.push({ name: pkg.name, version })

		if (isVersionPublished(pkg.name, version)) {
			logLine(`Skipping ${pkg.name}@${version} (already published)`)
			continue
		}

		// `npm publish` copies `workspace:*` into the tarball verbatim.
		const originalContent = readFileSync(pkgJsonPath, 'utf8')
		const resolved = resolveWorkspaceDeps(pkg, workspaceVersions)
		if (resolved) {
			writeFileSync(pkgJsonPath, `${JSON.stringify(pkg, null, 2)}\n`)
		}

		try {
			logLine(`Publishing ${pkg.name}@${version} (tag: ${publishTag})...`)
			// Not `bun publish`: it does not support OIDC Trusted Publishing.
			const publishArgs = ['publish', '--tag', publishTag, '--access', 'public']
			if (ci) {
				// Needs the `id-token: write` permission, so it fails outside CI.
				publishArgs.push('--provenance')
			}
			if (otp) {
				publishArgs.push('--otp', otp)
			}
			if (dryRun) {
				publishArgs.push('--dry-run')
			}
			runCommand('npm', publishArgs, { cwd: dir })
			published++
		} finally {
			if (resolved) {
				writeFileSync(pkgJsonPath, originalContent)
			}
		}
	}

	logLine(
		`${dryRun ? '[dry-run] Would publish' : 'Published'} ${published} package(s), skipped ${released.length - published}.`,
	)
	return released
}

/** A package whose trusted publisher lacks "Allow npm dist-tag" fails here, after publishing; enable it and re-run. */
function syncDocumentedInstallDistTags(
	packages: ReleasedPackage[],
	{ dryRun, otp }: { dryRun: boolean; otp?: string },
): void {
	for (const pkg of packages) {
		if (dryRun) {
			logLine(
				`[dry-run] Would sync ${DOCUMENTED_INSTALL_TAG} dist-tag for ${pkg.name}@${pkg.version}.`,
			)
			continue
		}

		logLine(
			`Syncing ${DOCUMENTED_INSTALL_TAG} dist-tag for ${pkg.name}@${pkg.version}...`,
		)
		const args = [
			'dist-tag',
			'add',
			`${pkg.name}@${pkg.version}`,
			DOCUMENTED_INSTALL_TAG,
		]
		if (otp) {
			args.push('--otp', otp)
		}
		runCommand('npm', args)
	}
}

function createGithubRelease(
	version: string,
	{ stable, dryRun }: { stable: boolean; dryRun: boolean },
): void {
	const tag = `v${version}`
	if (githubReleaseExists(tag)) {
		logLine(`GitHub release ${tag} already exists.`)
		return
	}
	if (dryRun) {
		logLine(`[dry-run] Would create GitHub release ${tag}.`)
		return
	}

	const notesFile = resolve(TMP_DIR, `release-notes-${version}.md`)
	writeFileSync(notesFile, `${buildReleaseNotes(version)}\n`)
	const args = [
		'release',
		'create',
		tag,
		'--target',
		gitHead(),
		'--title',
		tag,
		'--notes-file',
		notesFile,
	]
	if (!stable) {
		args.push('--prerelease')
	}
	runCommand('gh', args)
}

function githubReleaseExists(tag: string): boolean {
	const result = spawnSync(
		'gh',
		['release', 'view', tag, '--json', 'tagName'],
		{
			encoding: 'utf8',
			env: process.env,
		},
	)
	if (result.status === 0) return true
	if (/release not found/i.test(result.stderr ?? '')) return false
	fail(
		`Could not check GitHub release ${tag}: ${result.stderr || result.stdout}`,
	)
}

function detectRelease(): void {
	let claimed: string | null = null
	if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
		const subject = runCommand('git', [
			'log',
			'-1',
			'--format=%s',
		]).stdout.trim()
		claimed = parseReleaseSubject(subject)
		if (claimed === null) {
			logLine('Not a release commit.')
			writeGithubOutput({ release: 'false' })
			return
		}
	}

	const version = readReleaseVersion()
	if (claimed !== null && claimed !== version) {
		fail(
			`Release commit claims v${claimed}, but the packages are at ${version}.`,
		)
	}

	ensureTools(['npm', 'gh'])
	const complete =
		readWorkspacePackages()
			.filter(({ pkg }) => !pkg.private && pkg.name)
			.every(({ pkg }) => pkg.name && isVersionPublished(pkg.name, version)) &&
		githubReleaseExists(`v${version}`)
	if (complete) {
		logLine(`v${version} is already published and released.`)
		writeGithubOutput({ release: 'false' })
		return
	}

	logLine(`Release commit for v${version}.`)
	writeGithubOutput({ release: 'true', version })
}

function parseReleaseSubject(subject: string): string | null {
	const squash = /^release: v(\S+?)(?: \(#\d+\))?$/.exec(subject)
	if (squash) return squash[1]

	const merge = /^Merge pull request #\d+ from \S+?\/release\/v(\S+)$/.exec(
		subject,
	)
	if (merge) return merge[1]

	return null
}

/** In pre mode `changeset version` keeps consumed files on disk and records them in pre.json. */
function listUnreleasedChangesets(): string[] {
	const preState = getPreState()
	const consumed = new Set(
		preState?.mode === 'pre' ? (preState.changesets ?? []) : [],
	)
	return listChangesetFiles()
		.map((file) => file.replace(/\.md$/, ''))
		.filter((name) => !consumed.has(name))
}

/** Main moved after prepare: these changes would ship without a changelog entry. */
function assertNoUnreleasedChangesets(version: string): void {
	const unreleased = listUnreleasedChangesets()
	if (unreleased.length === 0) return

	fail(
		`Refusing to publish v${version}: ${unreleased.length} changeset(s) landed on main after this release was prepared, so their changes would ship without a changelog entry:\n` +
			unreleased.map((name) => `  .changeset/${name}.md`).join('\n') +
			'\nWait for the next beta PR or run "Release: prepare" manually, then merge the refreshed PR.',
	)
}

function assertNoMajorChangesets(): void {
	const majors: string[] = []

	for (const file of listChangesetFiles()) {
		const markdown = readFileSync(join(CHANGESET_DIR, file), 'utf8')
		for (const line of extractFrontMatter(markdown).split('\n')) {
			const entry = parseReleaseEntry(line)
			if (entry?.bumpType === 'major') {
				majors.push(`${file}: ${entry.packageName} -> major`)
			}
		}
	}

	if (majors.length > 0) {
		fail(
			`Only patch and minor changesets are allowed for this phase. Found disallowed entries:\n${majors.join('\n')}`,
		)
	}
}

function listChangesetFiles(): string[] {
	return readdirSync(CHANGESET_DIR).filter(
		(name) => name.endsWith('.md') && name !== 'README.md',
	)
}

function extractFrontMatter(markdown: string): string {
	const match = /^---\n([\s\S]*?)\n---/.exec(markdown)
	return match?.[1]?.trim() ?? ''
}

function parseReleaseEntry(
	line: string,
): { packageName: string; bumpType: string } | null {
	const match = /^['"]?([^'"]+)['"]?\s*:\s*(patch|minor|major)\s*$/.exec(
		line.trim(),
	)
	if (!match) {
		return null
	}

	return {
		packageName: match[1],
		bumpType: match[2],
	}
}

function ensureBetaPrereleaseMode(): void {
	const preState = getPreState()

	if (preState === null) {
		logLine('Entering beta prerelease mode...')
		runCommand('bun', ['run', 'changeset', '--', 'pre', 'enter', BETA_TAG])
		return
	}

	if (preState.mode !== 'pre') {
		fail(
			`Unsupported prerelease mode value in .changeset/pre.json: ${preState.mode}`,
		)
	}

	if (preState.tag !== BETA_TAG) {
		fail(
			`Prerelease mode already active for '${preState.tag}'. Expected '${BETA_TAG}'.`,
		)
	}
}

function exitPrereleaseModeForStable(): void {
	const preState = getPreState()

	if (preState === null) {
		logLine('Not in prerelease mode; cutting a stable release.')
		return
	}

	if (preState.mode === 'exit') {
		logLine('Prerelease mode already exited. Continuing with stable release.')
		return
	}

	if (preState.mode !== 'pre') {
		fail(
			`Unsupported prerelease mode value in .changeset/pre.json: ${preState.mode}`,
		)
	}

	logLine('Exiting beta prerelease mode to graduate to a stable release...')
	runCommand('bun', ['run', 'changeset', '--', 'pre', 'exit'])
}

function getPreState(): PreState | null {
	try {
		return JSON.parse(readFileSync(PRE_FILE, 'utf8')) as PreState
	} catch {
		return null
	}
}

function readReleaseVersion(): string {
	const versions = new Set(
		readWorkspacePackages()
			.filter(({ pkg }) => !pkg.private)
			.map(({ pkg }) => pkg.version ?? '(none)'),
	)
	const [version] = versions
	if (versions.size !== 1 || !version || version === '(none)') {
		fail(
			`Expected every publishable package to share one version (changesets "fixed" group), found: ${[...versions].join(', ')}`,
		)
	}
	return version
}

function isPrerelease(version: string): boolean {
	return version.includes('-')
}

function isVersionPublished(name: string, version: string): boolean {
	const result = spawnSync('npm', ['view', `${name}@${version}`, 'version'], {
		encoding: 'utf8',
		env: process.env,
	})

	return result.status === 0 && result.stdout.trim() === version
}

/** Changesets added in one commit share its hash, so entries are merged by text, not by hash. */
function buildReleaseNotes(version: string): string {
	const entries = new Map<string, ChangelogEntry>()

	for (const { dir, pkg } of readWorkspacePackages()) {
		if (pkg.private || !pkg.name) continue
		let changelog: string
		try {
			changelog = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')
		} catch {
			continue
		}

		for (const entry of parseChangelogSection(changelog, version)) {
			const existing = entries.get(entry.text)
			if (!existing) {
				entries.set(entry.text, { ...entry, packages: [pkg.name] })
				continue
			}
			if (!existing.packages.includes(pkg.name)) {
				existing.packages.push(pkg.name)
			}
			existing.rank = Math.min(existing.rank, entry.rank)
		}
	}

	if (entries.size === 0) {
		return '_No changelog entries._'
	}

	return CHANGE_HEADINGS.flatMap((heading, rank) => {
		const items = [...entries.values()].filter((entry) => entry.rank === rank)
		if (items.length === 0) return []
		return [
			`### ${heading}`,
			'',
			...items.map(
				(entry) =>
					`${entry.text}\n  <sub>${entry.packages.map((name) => `\`${name}\``).join(', ')}</sub>`,
			),
			'',
		]
	})
		.join('\n')
		.trimEnd()
}

function parseChangelogSection(
	changelog: string,
	version: string,
): Omit<ChangelogEntry, 'packages'>[] {
	const lines = changelog.split('\n')
	const start = lines.findIndex((line) => line.trim() === `## ${version}`)
	if (start === -1) return []

	const entries: Omit<ChangelogEntry, 'packages'>[] = []
	let rank = CHANGE_HEADINGS.length - 1
	let current: string[] | null = null

	const flush = () => {
		if (current === null) return
		const text = current.join('\n').trimEnd()
		if (!text.startsWith('- Updated dependencies')) {
			entries.push({ rank, text })
		}
		current = null
	}

	for (const line of lines.slice(start + 1)) {
		if (line.startsWith('## ')) break
		if (line.startsWith('### ')) {
			flush()
			const headingRank = CHANGE_HEADINGS.indexOf(line.slice(4).trim())
			rank = headingRank === -1 ? CHANGE_HEADINGS.length - 1 : headingRank
			continue
		}
		if (line.startsWith('- ')) {
			flush()
			current = [line]
			continue
		}
		current?.push(line)
	}
	flush()

	return entries
}

function parseArgs(argv: string[]): ReleaseArgs {
	const [command, ...flags] = argv
	const unknown = (allowed: string[]) =>
		flags.filter((flag) => !allowed.includes(flag))

	switch (command) {
		case 'prepare': {
			const extra = unknown(['--stable', '--auto'])
			if (extra.length > 0)
				fail(`Unknown argument(s) for prepare: ${extra.join(' ')}`)
			const stable = flags.includes('--stable')
			const auto = flags.includes('--auto')
			if (stable && auto) fail('Automatic preparation only supports beta.')
			return { command, stable, auto }
		}
		case 'publish': {
			const extra = unknown(['--dry-run', '--ci'])
			if (extra.length > 0)
				fail(`Unknown argument(s) for publish: ${extra.join(' ')}`)
			return {
				command,
				dryRun: flags.includes('--dry-run'),
				ci: flags.includes('--ci') || process.env.CI === 'true',
			}
		}
		case 'detect': {
			if (flags.length > 0)
				fail(`Unknown argument(s) for detect: ${flags.join(' ')}`)
			return { command }
		}
		default:
			fail(
				`Unknown command: ${command ?? '(none)'}. Usage: manual-release.ts prepare [--stable | --auto] | publish [--dry-run] [--ci] | detect`,
			)
	}
}

function ensureTools(
	tools: ('bun' | 'git' | 'npm' | 'gh' | 'changeset')[],
): void {
	for (const tool of tools) {
		if (tool === 'changeset') {
			runCommand('bun', ['run', 'changeset', '--', '--version'])
		} else {
			runCommand(tool, ['--version'])
		}
	}
}

function ensureOnMainBranch(): void {
	const branch = runCommand('git', [
		'rev-parse',
		'--abbrev-ref',
		'HEAD',
	]).stdout.trim()
	if (branch !== 'main') {
		fail(`Release must run on main. Current branch: ${branch}`)
	}
}

function ensureCleanWorkingTree(): void {
	const status = runCommand('git', ['status', '--porcelain']).stdout.trim()
	if (status.length > 0) {
		fail(`Working tree is not clean:\n${status}`)
	}
}

function mainIsCurrent(baseSha: string, auto: boolean): boolean {
	runCommand('git', ['fetch', 'origin', 'main'])
	const remote = runCommand('git', ['rev-parse', 'FETCH_HEAD']).stdout.trim()
	if (baseSha === remote) return true
	if (!auto)
		fail(
			`Expected main at ${baseSha}, but found ${remote}. Pull locally or re-run "Release: prepare" with the same channel in Actions.`,
		)
	logLine('Main advanced. Leaving preparation to the newer push.')
	return false
}

function ensureNpmAuth(): void {
	runCommand('npm', ['whoami'])
}

function gitHead(): string {
	return runCommand('git', ['rev-parse', 'HEAD']).stdout.trim()
}

function runQualityGates(): void {
	logLine('Running quality gates (typecheck, lint, test, build)...')
	runCommand('bun', ['run', 'verify'])
}

function runReleaseGuards(): void {
	logLine(
		'Running release guards (lockfile + internal workspace deps + packed tarballs)...',
	)
	runCommand('bun', ['install', '--frozen-lockfile'])
	runCommand('bun', ['run', 'check:workspace-deps'])
	runCommand('bun', ['run', 'check:packed-deps'])
}

async function promptForOtp(): Promise<string> {
	const rl = createInterface({ input: stdin, output: stdout })
	try {
		const otp = await rl.question('Enter npm OTP to publish: ')
		const trimmed = otp.trim()
		if (trimmed.length === 0) {
			fail('No OTP provided. Publish cancelled.')
		}
		return trimmed
	} finally {
		rl.close()
	}
}

function writeGithubOutput(values: Record<string, string>): void {
	const outputFile = process.env.GITHUB_OUTPUT
	if (!outputFile) return
	appendFileSync(
		outputFile,
		Object.entries(values)
			.map(([key, value]) => `${key}=${value}\n`)
			.join(''),
	)
}

function runCommand(
	command: string,
	args: string[],
	options?: { cwd?: string },
): CommandResult {
	const renderedCommand = `${command} ${args.map(shellQuote).join(' ')}`
	logLine(`$ ${renderedCommand}`)

	const result = spawnSync(command, args, {
		cwd: options?.cwd ?? process.cwd(),
		encoding: 'utf8',
		env: process.env,
		// The 1 MiB default would kill a command with more output, such as verify.
		maxBuffer: 256 * 1024 * 1024,
	})

	const stdoutText = result.stdout ?? ''
	const stderrText = result.stderr ?? ''

	if (stdoutText.length > 0) {
		writeAll(1, stdoutText)
		appendLog(stdoutText)
	}

	if (stderrText.length > 0) {
		writeAll(2, stderrText)
		appendLog(stderrText)
	}

	if (result.status !== 0) {
		fail(`Command failed (${result.status}): ${renderedCommand}`)
	}

	return {
		stdout: stdoutText,
		stderr: stderrText,
	}
}

function shellQuote(value: string): string {
	if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
		return value
	}

	return `'${value.replaceAll("'", "'\\''")}'`
}

function logLine(message: string): void {
	writeAll(1, `${message}\n`)
	appendLog(`${message}\n`)
}

/** Bun makes stdout and stderr non-blocking: `writeSync` to a pipe can write only part or throw EAGAIN. */
function writeAll(fd: number, text: string): void {
	const bytes = Buffer.from(text)
	let offset = 0
	while (offset < bytes.length) {
		let written = 0
		try {
			written = writeSync(fd, bytes, offset)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error
		}
		if (written === 0) Bun.sleepSync(10)
		offset += written
	}
}

function appendLog(message: string): void {
	writeFileSync(LOG_FILE, message, { encoding: 'utf8', flag: 'a' })
}

function fail(message: string): never {
	logLine(`ERROR: ${message}`)
	process.exit(1)
}

await main()
