import { LOCK_TIMINGS } from './lock.js'

const INTERRUPT_WAIT_MS = 30_000

// While above 0, requests are still sent after a Ctrl-C.
let cleanups = 0

export async function asCleanup<T>(fn: () => Promise<T>): Promise<T> {
  cleanups += 1
  try {
    return await fn()
  } finally {
    cleanups -= 1
  }
}

export function assertNotInterrupted(signal: AbortSignal): void {
  if (signal.aborted && cleanups === 0) throw signal.reason
}

export interface InterruptLock {
  claim?: string
  released?: boolean
}

/** On a timeout or a second SIGINT the lock claim stays in place: a request of the run may still be in flight. */
export async function withInterrupt<T>(controller: AbortController, lock: InterruptLock, body: () => Promise<T>): Promise<T> {
  let received = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const exitNow = (why: string) => {
    process.stderr.write(`migrate: ${why}, exiting at once. ${lockLine(lock, true)}\n`)
    process.exit(130)
  }
  const onSignal = () => {
    if (received) exitNow('SIGINT again')
    received = true
    controller.abort(new Error('The run was interrupted (SIGINT).'))
    timer = setTimeout(() => exitNow(`the run did not stop within ${INTERRUPT_WAIT_MS / 1000}s of SIGINT`), INTERRUPT_WAIT_MS)
  }
  process.on('SIGINT', onSignal)
  let stopError: unknown
  try {
    return await body()
  } catch (error) {
    stopError = error
    throw error
  } finally {
    process.off('SIGINT', onSignal)
    if (timer) clearTimeout(timer)
    if (received) {
      const detail = stopError instanceof Error && stopError !== controller.signal.reason ? `\n${stopError.message}` : ''
      process.stderr.write(`migrate: interrupted (SIGINT). No new statement was started. ${lockLine(lock, false)}${detail}\n`)
      process.exit(130)
    }
  }
}

function lockLine(lock: InterruptLock, exitingNow: boolean): string {
  if (lock.claim === undefined) return 'This run held no migrate lock.'
  if (lock.released) return 'The migrate lock is released.'
  if (!exitingNow) return `The migrate lock claim ${lock.claim} could not be released.`
  return `The migrate lock claim ${lock.claim} stays in place, since a request of this run may still be in flight: ` +
    `other runs can take the lock ${LOCK_TIMINGS.leaseMs / 1000}s after its last heartbeat, or, once this process has exited, ` +
    `with chkit migrate --apply --break-lock ${lock.claim}.`
}
