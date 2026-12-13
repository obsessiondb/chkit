import { addAbortListener } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

import pLimit from 'p-limit'

const MAX_TIMER_MS = 2_147_483_647

interface AdmissionDeadline {
  at: number
  reason: Error
}

export interface RequestQueue {
  run<T>(operation: () => Promise<T>, signal: AbortSignal, deadline?: AdmissionDeadline): Promise<T>
  pauseFor(milliseconds: number): void
}

export function createRequestQueue(concurrency: number): RequestQueue {
  const limit = pLimit(concurrency)
  let resumeAt = 0
  return {
    run(operation, signal, deadline) {
      if (signal.aborted) return Promise.reject(signal.reason)
      return new Promise((resolve, reject) => {
        const expiry = deadline ? new AbortController() : undefined
        const waiting = expiry ? AbortSignal.any([signal, expiry.signal]) : signal
        const stopDeadline = expiry && deadline ? startDeadline(deadline.at, () => expiry.abort(deadline.reason)) : undefined
        // The caller can leave on abort while an uncooperative operation still owns its permit.
        const listener = addAbortListener(waiting, () => {
          stopDeadline?.()
          reject(waiting.reason)
        })
        void limit(async () => {
          while (true) {
            waiting.throwIfAborted()
            const now = performance.now()
            if (deadline && Math.max(now, resumeAt) >= deadline.at) throw deadline.reason
            const remaining = resumeAt - now
            if (remaining <= 0) {
              stopDeadline?.()
              return operation()
            }
            await sleep(Math.min(remaining, MAX_TIMER_MS), undefined, { signal: waiting })
          }
        }).then(resolve, reject).finally(() => {
          stopDeadline?.()
          listener[Symbol.dispose]()
        })
      })
    },
    pauseFor(milliseconds) {
      if (Number.isFinite(milliseconds) && milliseconds > 0) resumeAt = Math.max(resumeAt, performance.now() + milliseconds)
    },
  }
}

function startDeadline(at: number, expire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const check = () => {
    const remaining = at - performance.now()
    if (remaining <= 0) expire()
    else timer = setTimeout(check, Math.min(remaining, MAX_TIMER_MS))
  }
  check()
  return () => clearTimeout(timer)
}
