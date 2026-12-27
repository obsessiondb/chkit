#!/usr/bin/env bun
/** Fails if a package has an ObsessionDB test (AGENTS.md, "Test boundaries") that no `test:obsessiondb` script runs. */
import { readFileSync } from 'node:fs'
import { sep } from 'node:path'

const missing = new Set<string>()
for (const file of new Bun.Glob(
	'{packages,apps,test,registry,examples}/**/*.obsessiondb.e2e.test.ts',
).scanSync()) {
	if (file.includes('node_modules')) continue
	const parts = file.split(sep)
	const dir = parts.slice(0, parts[0] === 'registry' ? 1 : 2).join('/')
	const { scripts } = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'))
	if (!scripts?.['test:obsessiondb']) missing.add(`${dir}: ${file}`)
}
if (missing.size > 0) {
	console.error(
		`These packages need a "test:obsessiondb" script to run their ObsessionDB tests:\n${[...missing].join('\n')}`,
	)
	process.exit(1)
}
