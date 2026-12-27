import { expect } from 'bun:test'
import { join } from 'node:path'
import { formatTestDiagnostic } from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'

export const root = join(import.meta.dir, '../../../..')
export const cli = join(root, 'packages/cli/dist/bin/chkit.js')
export const core = join(root, 'packages/core/dist/index.js')

/** The built CLI. Bun starts it in a third of Node's time, so only tests about Node pass 'node'. */
export function builtCli(cwd: string, config: string, journal: string, runtime: 'bun' | 'node' = 'bun') {
  const run = (...args: string[]) => spawnWithTimeout([runtime, cli, ...args, '--config', config, '--json'], {
    cwd, env: { CHKIT_JOURNAL_TABLE: journal, CI: '1' },
  })
  const ok = (...args: string[]) => {
    const result = run(...args)
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(0)
    return JSON.parse(result.stdout)
  }
  return { run, ok }
}
