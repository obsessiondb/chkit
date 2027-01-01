#!/usr/bin/env bun
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const DEPENDENCY_FIELDS = [
	'dependencies',
	'devDependencies',
	'optionalDependencies',
	'peerDependencies',
] as const

export type ExportsField = string | { [key: string]: ExportsField }

export type PackageJson = {
	name?: string
	version?: string
	private?: boolean
	dependencies?: Record<string, string>
	devDependencies?: Record<string, string>
	optionalDependencies?: Record<string, string>
	peerDependencies?: Record<string, string>
	exports?: ExportsField
}

export type WorkspacePackage = {
	dir: string
	pkgJsonPath: string
	pkg: PackageJson
}

const PACKAGES_DIR = resolve('packages')

export function readWorkspacePackages(
	packagesDir: string = PACKAGES_DIR,
): WorkspacePackage[] {
	return readdirSync(packagesDir)
		.map((name) => join(packagesDir, name))
		.filter((dir) => {
			try {
				return statSync(join(dir, 'package.json')).isFile()
			} catch {
				return false
			}
		})
		.map((dir) => {
			const pkgJsonPath = join(dir, 'package.json')
			const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as PackageJson
			return { dir, pkgJsonPath, pkg }
		})
}

export function buildWorkspaceVersions(
	packages: WorkspacePackage[],
): Map<string, string> {
	const versions = new Map<string, string>()
	for (const { pkg } of packages) {
		if (pkg.name && pkg.version) {
			versions.set(pkg.name, pkg.version)
		}
	}
	return versions
}

export function isWorkspaceSpecifier(specifier: string): boolean {
	return specifier.startsWith('workspace:')
}

export function resolveWorkspaceDeps(
	pkg: PackageJson,
	workspaceVersions: Map<string, string>,
): boolean {
	let changed = false

	for (const field of DEPENDENCY_FIELDS) {
		const deps = pkg[field]
		if (!deps) continue

		for (const [name, specifier] of Object.entries(deps)) {
			if (!isWorkspaceSpecifier(specifier)) continue

			const version = workspaceVersions.get(name)
			if (!version) {
				throw new Error(
					`Cannot resolve ${field}["${name}"]: workspace specifier used but no matching workspace package found.`,
				)
			}

			deps[name] = version
			changed = true
		}
	}

	return changed
}
