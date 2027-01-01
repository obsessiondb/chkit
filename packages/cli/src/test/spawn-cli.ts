/** `Bun.spawnSync` blocks the event loop, so bun's per-test timeout cannot fire while a child runs: without a spawn-level timeout a stalled child hangs the whole run. */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_CLI_TIMEOUT_MS = 120_000

export interface SpawnResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface SpawnOptions {
  cwd: string
  env?: Record<string, string | undefined>
  timeoutMs?: number
}

export class SpawnTimeoutError extends Error {
  constructor(
    readonly cmd: string[],
    readonly timeoutMs: number,
    readonly stdout: string,
    readonly stderr: string
  ) {
    super(
      [
        `Command timed out after ${timeoutMs}ms and was killed: ${cmd.join(' ')}`,
        `--- stdout (partial) ---\n${stdout || '(empty)'}`,
        `--- stderr (partial) ---\n${stderr || '(empty)'}`,
      ].join('\n')
    )
    this.name = 'SpawnTimeoutError'
  }
}

/** The developer's `~/.config/chkit` must not reach a test: a profile config is layered under every project config, and a leftover ObsessionDB login prints a warning on stderr. */
export function createIsolatedCliEnv(env?: Record<string, string | undefined>): {
  env: Record<string, string | undefined>
  cleanup: () => void
} {
  const configHome = mkdtempSync(join(tmpdir(), 'chkit-test-xdg-'))
  return {
    env: { ...process.env, XDG_CONFIG_HOME: configHome, ...env },
    cleanup: () => rmSync(configHome, { recursive: true, force: true }),
  }
}

export function spawnWithTimeout(cmd: string[], options: SpawnOptions): SpawnResult {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
  const isolated = createIsolatedCliEnv(options.env)
  let result: ReturnType<typeof Bun.spawnSync>
  try {
    result = Bun.spawnSync({
      cmd,
      cwd: options.cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      env: isolated.env,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    })
  } finally {
    isolated.cleanup()
  }
  const stdout = new TextDecoder().decode(result.stdout)
  const stderr = new TextDecoder().decode(result.stderr)

  if (result.exitedDueToTimeout) {
    throw new SpawnTimeoutError(cmd, timeoutMs, stdout, stderr)
  }

  return { exitCode: result.exitCode ?? 1, stdout, stderr }
}
