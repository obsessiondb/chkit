/**
 * CLI-specific E2E test utilities.
 *
 * Re-exports shared ClickHouse utilities from @chkit/clickhouse/e2e-testkit
 * and adds CLI runner helpers (Bun-specific).
 */

import { mkdtempSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import type { ClickHouseExecutor } from '@chkit/clickhouse'
import { quoteIdent } from '@chkit/clickhouse/e2e-testkit'

import { createIsolatedCliEnv, spawnWithTimeout } from './spawn-cli.js'

// Re-export all shared utilities so CLI tests only need one import
export {
  getLiveEnv,
  createLiveExecutor,
  createStatelessLiveExecutor,
  createDatabase,
  dropDatabase,
  quoteIdent,
  createPrefix,
  createJournalTableName,
  waitForTable,
  waitForTableAbsent,
  waitForView,
  waitForColumn,
  waitForDictionary,
  waitForRows,
  pollUntil,
  runOnceVisible,
  runOnEveryReplica,
} from '@chkit/clickhouse/e2e-testkit'

const WORKSPACE_ROOT = resolve(import.meta.dir, '../../../..')
const CLI_ENTRY = join(WORKSPACE_ROOT, 'packages/cli/src/bin/chkit.ts')
export const CORE_ENTRY = join(WORKSPACE_ROOT, 'packages/core/src/index.ts')

// ---------------------------------------------------------------------------
// CLI runner
// ---------------------------------------------------------------------------

export interface CliResult {
  exitCode: number
  stdout: string
  stderr: string
}

export function runCli(
  cwd: string,
  args: string[],
  extraEnv: Record<string, string> = {},
  { timeoutMs }: { timeoutMs?: number } = {}
): CliResult {
  return spawnWithTimeout(['bun', CLI_ENTRY, ...args], { cwd, env: extraEnv, timeoutMs })
}

/**
 * Starts the CLI without waiting for it, for tests that run several at once.
 * Like runCli, the child is killed after `timeoutMs`; `kill` ends it earlier
 * (SIGKILL unless given another signal).
 */
export function startCli(
  cwd: string,
  args: string[],
  extraEnv: Record<string, string> = {},
  { timeoutMs = 120_000 }: { timeoutMs?: number } = {}
): { result: Promise<CliResult>; kill: (signal?: NodeJS.Signals) => void } {
  const isolated = createIsolatedCliEnv(extraEnv)
  // Files, not pipes: Bun 1.4.4 sometimes never ends the stdout stream of a
  // child that has exited, and the test then waits until its time limit.
  const output = mkdtempSync(join(tmpdir(), 'chkit-test-cli-'))
  const [stdout, stderr] = [join(output, 'stdout'), join(output, 'stderr')]
  const proc = Bun.spawn(['bun', CLI_ENTRY, ...args], {
    cwd,
    env: isolated.env,
    stdout: Bun.file(stdout),
    stderr: Bun.file(stderr),
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  })
  const result = proc.exited
    .then(async (exitCode) => ({
      exitCode,
      stdout: await readFile(stdout, 'utf8'),
      stderr: await readFile(stderr, 'utf8'),
    }))
    .finally(async () => {
      isolated.cleanup()
      await rm(output, { recursive: true, force: true })
    })
  return { result, kill: (signal = 'SIGKILL') => proc.kill(signal) }
}

/**
 * Reads until `predicate` accepts the value, for a state that only a CLI still
 * running can reach. Throws with the CLI's output once `run` ends without it.
 * A failing read counts as not there yet: the run may still create the table.
 */
export async function waitDuringRun<T>(
  run: { result: Promise<CliResult> },
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
): Promise<T> {
  let ended: CliResult | undefined
  void run.result.then((result) => {
    ended = result
  })
  for (;;) {
    let last: unknown
    try {
      const value = await read()
      if (predicate(value)) return value
      last = value
    } catch (error) {
      last = error instanceof Error ? error.message : error
    }
    if (ended) {
      throw new Error(formatTestDiagnostic(`the run ended before ${label}; last read: ${JSON.stringify(last)}`, ended))
    }
    await sleep(200)
  }
}

function isValidJson(str: string): boolean {
  try {
    JSON.parse(str)
    return true
  } catch {
    return false
  }
}

export async function runCliWithRetry(
  cwd: string,
  args: string[],
  {
    maxAttempts = 5,
    delayMs = 2000,
    extraEnv = {},
    timeoutMs,
  }: {
    maxAttempts?: number
    delayMs?: number
    extraEnv?: Record<string, string>
    timeoutMs?: number
  } = {}
): Promise<CliResult> {
  const expectJson = args.includes('--json')
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = runCli(cwd, args, extraEnv, { timeoutMs })
    if (result.exitCode === 0 && (!expectJson || isValidJson(result.stdout))) return result
    if (attempt === maxAttempts) return result
    await sleep(delayMs)
  }
  return runCli(cwd, args, extraEnv, { timeoutMs })
}

// ---------------------------------------------------------------------------
// Polling helpers
// ---------------------------------------------------------------------------

/**
 * Polls a CLI command until a predicate on the parsed JSON output passes.
 * Useful for waiting on managed-ClickHouse (e.g. ObsessionDB) replication lag after writes.
 */
export async function waitForCliJson<T>(
  cwd: string,
  args: string[],
  predicate: (payload: T) => boolean,
  {
    maxAttempts = 10,
    delayMs = 1000,
    extraEnv = {},
    timeoutMs,
  }: {
    maxAttempts?: number
    delayMs?: number
    extraEnv?: Record<string, string>
    timeoutMs?: number
  } = {}
): Promise<{ result: CliResult; payload: T }> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = runCli(cwd, args, extraEnv, { timeoutMs })
    if (result.exitCode === 0 && isValidJson(result.stdout)) {
      const payload = JSON.parse(result.stdout) as T
      if (predicate(payload)) return { result, payload }
    }
    if (attempt === maxAttempts) {
      throw new Error(
        `waitForCliJson: predicate not satisfied after ${maxAttempts} attempts.\n` +
          formatTestDiagnostic('last attempt', result)
      )
    }
    await sleep(delayMs)
  }
  throw new Error('waitForCliJson: unreachable')
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

/**
 * Formats a structured diagnostic for test failures involving CLI results.
 */
export function formatTestDiagnostic(
  label: string,
  result: CliResult,
  extra?: Record<string, unknown>
): string {
  const parts = [
    `--- ${label} ---`,
    `exitCode: ${result.exitCode}`,
    `stdout:\n${result.stdout}`,
    `stderr:\n${result.stderr}`,
  ]
  if (extra) {
    parts.push(`extra: ${JSON.stringify(extra, null, 2)}`)
  }
  return parts.join('\n')
}

/**
 * The migrate lock claim that a killed run left behind in the journal
 * (#716), for `--break-lock`.
 */
export async function heldLockClaim(
  executor: ClickHouseExecutor,
  database: string,
  journalTable: string,
): Promise<string> {
  const rows = await executor.query<{ claim: string }>(
    `SELECT substring(name, ${'__chkit_migrate_lock__/'.length + 1}) AS claim FROM ${quoteIdent(database)}.${quoteIdent(journalTable)} ` +
      "WHERE startsWith(name, '__chkit_migrate_lock__/') GROUP BY name " +
      "HAVING max(applied_at) < toDateTime64('2299-01-01 00:00:00', 3, 'UTC') SETTINGS select_sequential_consistency = 1",
  )
  if (rows.length !== 1) throw new Error(`expected one held migrate lock claim, found ${JSON.stringify(rows)}`)
  return (rows[0] as { claim: string }).claim
}
