import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, resolve } from 'node:path'
import process from 'node:process'

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'

// Both are explicit, so the config's imports resolve under non-hoisting layouts such as pnpm.
const PROJECT_PACKAGES: ReadonlyArray<string> = ['chkit', '@chkit/core']

const SUPPORTED: ReadonlyArray<PackageManager> = ['npm', 'pnpm', 'yarn', 'bun']

export function projectHasCoreDependency(cwd: string): boolean {
  try {
    const require = createRequire(resolve(cwd, 'noop.js'))
    require.resolve('@chkit/core')
    return true
  } catch {
    return false
  }
}

export function detectPackageManager(env: NodeJS.ProcessEnv = process.env): PackageManager {
  const userAgent = env.npm_config_user_agent
  const name = userAgent?.split(' ')[0]?.split('/')[0]
  return name && isSupported(name) ? name : 'bun'
}

export function installCommand(pm: PackageManager): { cmd: string; args: string[] } {
  const packages = [...PROJECT_PACKAGES]
  switch (pm) {
    case 'npm':
      return { cmd: 'npm', args: ['install', '-D', ...packages] }
    case 'pnpm':
      return { cmd: 'pnpm', args: ['add', '-D', ...packages] }
    case 'yarn':
      return { cmd: 'yarn', args: ['add', '-D', ...packages] }
    case 'bun':
      return { cmd: 'bun', args: ['add', '-d', ...packages] }
  }
}

export async function ensureProjectDependencies(
  cwd: string,
  print: (msg: string) => void,
): Promise<boolean> {
  if (projectHasCoreDependency(cwd)) return false

  await ensurePackageJson(cwd)
  const pm = detectPackageManager()
  const { cmd, args } = installCommand(pm)

  print(`No dependencies found — installing chkit with ${cmd}…`)
  try {
    await run(cmd, args, cwd)
    return true
  } catch {
    print(`Could not install dependencies automatically. Run this first, then retry: ${cmd} ${args.join(' ')}`)
    return false
  }
}

async function ensurePackageJson(cwd: string): Promise<void> {
  const pkgPath = resolve(cwd, 'package.json')
  if (existsSync(pkgPath)) return
  const name = basename(cwd).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '') || 'chkit-project'
  const manifest = { name, private: true, type: 'module' }
  await writeFile(pkgPath, `${JSON.stringify(manifest, null, 2)}\n`)
}

function run(command: string, args: ReadonlyArray<string>, cwd: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' })
    child.on('close', (code) => {
      if (code === 0) resolvePromise()
      else reject(new Error(`${command} ${args.join(' ')} exited with code ${code}`))
    })
    child.on('error', reject)
  })
}

function isSupported(value: string): value is PackageManager {
  return (SUPPORTED as ReadonlyArray<string>).includes(value)
}
