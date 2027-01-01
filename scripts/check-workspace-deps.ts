#!/usr/bin/env bun
import {
	buildWorkspaceVersions,
	DEPENDENCY_FIELDS,
	isWorkspaceSpecifier,
	readWorkspacePackages,
} from './workspace-deps'

function main(): void {
	const packages = readWorkspacePackages()
	const internalNames = new Set(buildWorkspaceVersions(packages).keys())

	const violations: string[] = []
	let checked = 0

	for (const { pkg } of packages) {
		if (pkg.private) continue
		checked++

		for (const field of DEPENDENCY_FIELDS) {
			const deps = pkg[field]
			if (!deps) continue

			for (const [name, specifier] of Object.entries(deps)) {
				if (!internalNames.has(name)) continue
				if (isWorkspaceSpecifier(specifier)) continue

				violations.push(
					`${pkg.name}: ${field}["${name}"] = "${specifier}" (expected a workspace: specifier)`,
				)
			}
		}
	}

	if (violations.length > 0) {
		console.error(
			'Internal dependency check FAILED.\n\n' +
				'Publishable packages must reference sibling workspace packages via the\n' +
				'`workspace:` protocol so the publish step stamps in the just-released\n' +
				'version. The following pins would go stale silently:\n',
		)
		for (const violation of violations) {
			console.error(`  ✗ ${violation}`)
		}
		console.error(
			'\nFix: replace each pin with "workspace:*" and run `bun install`.',
		)
		process.exit(1)
	}

	console.log(
		`Internal dependency check passed: all internal deps across ${checked} publishable package(s) use the workspace: protocol.`,
	)
}

main()
