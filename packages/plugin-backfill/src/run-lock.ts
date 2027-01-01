import { randomBytes } from 'node:crypto'
import { link, readFile, unlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'

import { BackfillInterruptedError } from './async-backfill.js'
import { BackfillConfigError } from './errors.js'
import { mkdirDurably, nowIso, syncDirectory, writeFileDurably } from './state.js'

/**
 * chkit-py takes the same lock: same path and format.
 * Never taken over, because no pid or host check proves a holder dead (PID namespaces, containers, reused pids).
 */
interface RunLockRecord {
  pid: number
  host: string
  startedAt: string
  token: string
}

export interface RunLock {
  release(): Promise<void>
}

export function runLockPath(runsDir: string, planId: string): string {
  return join(runsDir, `${planId}.lock`)
}

/** Syncs every directory entry first, so a power loss after a send cannot drop the checkpoint that names it. */
export async function acquireRunLock(lockPath: string, planId: string): Promise<RunLock> {
  const runsDir = dirname(lockPath)
  await mkdirDurably(runsDir)
  await syncDirectory(dirname(runsDir))
  await syncDirectory(dirname(dirname(runsDir)))
  const record: RunLockRecord = {
    pid: process.pid,
    host: hostname(),
    startedAt: nowIso(),
    token: randomBytes(8).toString('hex'),
  }
  // Written beside the lock, then linked: a link fails when the lock exists, and no reader sees a half-written one.
  const tmpPath = `${lockPath}.${record.token}.tmp`
  await writeFileDurably(tmpPath, `${JSON.stringify(record)}\n`)
  try {
    await link(tmpPath, lockPath)
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined)
    if (errorCode(error) !== 'EEXIST') throw error
    throw lockBusyError(planId, lockPath, await readLockRecord(lockPath))
  }
  // Owned from the link on, so a later failure must remove the lock.
  const release = () => releaseRunLock(lockPath, record.token)
  try {
    await unlink(tmpPath)
    await syncDirectory(runsDir)
  } catch (error) {
    const removal = await release().then(
      () => 'was removed',
      (removeError: unknown) => `could not be removed (${errorMessage(removeError)}): delete it once no run, resume or cancel of this plan runs`,
    )
    throw new Error(`Backfill plan ${planId}: could not take its lock (${errorMessage(error)}); the lock file ${lockPath} ${removal}.`, { cause: error })
  }
  return { release }
}

/**
 * The first SIGINT or SIGTERM aborts the signal and waits for `body`; a second one exits at once and leaves the lock,
 * because `body` can still write the checkpoint or send a chunk.
 */
export async function withRunLock<T>(
  lockPath: string,
  planId: string,
  body: (signal: AbortSignal) => Promise<T>,
  options: { command?: 'run' | 'cancel' } = {},
): Promise<T> {
  const controller = new AbortController()
  let received: NodeJS.Signals | undefined
  let held = false
  const onSignal = (name: NodeJS.Signals) => {
    if (received) {
      process.stderr.write(`${secondSignalMessage(planId, name, options.command ?? 'run', held && released !== 'released' ? lockPath : undefined)}\n`)
      process.exit(name === 'SIGINT' ? 130 : 143)
    }
    received = name
    controller.abort()
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  let released: string | undefined
  let note: string | undefined
  try {
    const lock = await acquireRunLock(lockPath, planId)
    held = true
    const release = async () => {
      released = await lock.release().then(
        () => 'released',
        (error: unknown) => `could not be removed (${errorMessage(error)}): delete ${lockPath} once no run, resume or cancel of this plan runs`,
      )
    }
    let result: T
    try {
      result = await body(controller.signal)
    } catch (error) {
      if (error instanceof BackfillInterruptedError) note = error.note
      if (error instanceof BackfillInterruptedError && error.keepLock) {
        released = `stays in place at ${lockPath}: once this process has exited, delete it and re-run`
      } else {
        await release()
      }
      throw error
    }
    await release()
    if (released !== 'released' && !received) throw new Error(`Backfill plan ${planId}: the lock ${released}.`)
    return result
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    if (received) {
      const message = interruptMessage(planId, received, options.command ?? 'run', released)
      process.stderr.write(`${note ? `${message} ${note}` : message}\n`)
      process.exit(received === 'SIGINT' ? 130 : 143)
    }
  }
}

function secondSignalMessage(planId: string, signal: string, command: 'run' | 'cancel', lockPath: string | undefined): string {
  const sending = command === 'cancel' ? '.' : ': a chunk being sent may still reach the server, and its attempt stays recorded as one that may have run.'
  const lock = lockPath
    ? `The lock ${lockPath} stays in place${sending} Once this process has exited, delete the lock and re-run.`
    : 'The lock is not held.'
  return `Backfill plan ${planId}: ${signal} again, exiting at once. ${lock}`
}

function interruptMessage(planId: string, signal: string, command: 'run' | 'cancel', released: string | undefined): string {
  const lock = released === undefined
    ? 'the lock was not taken'
    : released === 'released' ? 'the lock is released' : `the lock ${released}`
  if (command === 'cancel') return `Backfill plan ${planId}: cancel interrupted (${signal}); ${lock}.`
  return `Backfill plan ${planId}: interrupted (${signal}). No new chunk was submitted, and ${lock}; a chunk already submitted keeps running on the server, and a resume attaches to it.`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readLockRecord(lockPath: string): Promise<RunLockRecord | undefined> {
  let text: string
  try {
    text = await readFile(lockPath, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  }
  try {
    const parsed = JSON.parse(text) as Partial<RunLockRecord>
    if (
      typeof parsed.pid === 'number' &&
      typeof parsed.host === 'string' &&
      typeof parsed.startedAt === 'string' &&
      typeof parsed.token === 'string'
    ) {
      return { pid: parsed.pid, host: parsed.host, startedAt: parsed.startedAt, token: parsed.token }
    }
  } catch {
    // Not JSON.
  }
  return undefined
}

async function releaseRunLock(lockPath: string, token: string): Promise<void> {
  const holder = await readLockRecord(lockPath)
  if (holder?.token !== token) return
  await unlink(lockPath)
  await syncDirectory(dirname(lockPath))
}

function lockBusyError(planId: string, lockPath: string, holder: RunLockRecord | undefined): BackfillConfigError {
  const by = holder ? `pid ${holder.pid} on ${holder.host}, since ${holder.startedAt}` : 'its lock file cannot be read'
  return new BackfillConfigError(
    `Backfill plan ${planId} is locked by another run, resume or cancel (${by}). Wait for it to end. If it has ended without releasing the lock, confirm that its process no longer runs, then delete ${lockPath} and re-run.`,
  )
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined
}
