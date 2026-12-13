import { addAbortListener } from 'node:events'

import type { PipelineRequestLimit } from './types.js'

const MAX_TIMER_MS = 2_147_483_647
const GROUP_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/

interface AdmissionDeadline {
  at: number
  reason: Error
}

export interface RequestQueue {
  run<T>(operation: () => Promise<T>, signal: AbortSignal, deadline?: AdmissionDeadline): Promise<T>
  pauseFor(milliseconds: number): void
}

export interface RequestScheduler extends RequestQueue {
  forGroup(group: string, cooldownKey?: string): RequestQueue
  forPartition(cooldownKey: string): RequestQueue
}

interface Cooldown {
  resumeAt: number
}

interface RequestGroup extends Cooldown {
  active: number
  maxConcurrent: number
  minIntervalMs: number
  nextStartAt: number
  cooldowns: Map<string, Cooldown>
}

interface WaitingRequest {
  group: RequestGroup
  cooldown: Cooldown
  deadline: AdmissionDeadline | undefined
  admit: () => void
  reject: (cause: unknown) => void
}

export function createRequestQueue(
  concurrency: number,
  limits?: Readonly<Record<string, PipelineRequestLimit>>,
): RequestScheduler {
  if (!(concurrency === Infinity || Number.isInteger(concurrency) && concurrency > 0)) {
    throw new TypeError('Request concurrency must be a positive integer or Infinity.')
  }
  assertRequestLimits(limits)
  const ungrouped = createGroup({}, concurrency)
  const groups = new Map(Object.entries(limits ?? {}).map(([id, limit]) => [id, createGroup(limit, concurrency)]))
  const pending = new Set<WaitingRequest>()
  let active = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let drainScheduled = false

  return {
    ...bind(ungrouped, ungrouped),
    forGroup(id, cooldownKey) {
      const group = groups.get(id)
      if (group === undefined) throw new Error(`No request limit is defined for group "${id}".`)
      return cooldownKey === undefined ? bind(group, group) : bindPartition(group, cooldownKey)
    },
    forPartition: (cooldownKey) => bindPartition(ungrouped, cooldownKey),
  }

  function bindPartition(group: RequestGroup, key: string): RequestQueue {
    let cooldown = group.cooldowns.get(key)
    if (!cooldown) {
      cooldown = { resumeAt: 0 }
      group.cooldowns.set(key, cooldown)
    }
    return bind(group, cooldown)
  }

  function bind(group: RequestGroup, cooldown: Cooldown): RequestQueue {
    return {
      run(operation, signal, deadline) {
        if (signal.aborted) return Promise.reject(signal.reason)
        return new Promise((resolve, reject) => {
          const request: WaitingRequest = {
            group,
            cooldown,
            deadline,
            admit: () => {
              // Aborting the caller never releases a permit held by unfinished transport.
              void invoke(operation).then(resolve, reject).finally(() => {
                listener[Symbol.dispose]()
                group.active -= 1
                active -= 1
                scheduleDrain()
              })
            },
            reject: (cause) => {
              listener[Symbol.dispose]()
              reject(cause)
            },
          }
          const listener = addAbortListener(signal, () => {
            if (pending.delete(request)) scheduleDrain()
            request.reject(signal.reason)
          })
          pending.add(request)
          scheduleDrain()
        })
      },
      pauseFor(milliseconds) {
        if (Number.isFinite(milliseconds) && milliseconds > 0) {
          cooldown.resumeAt = Math.max(cooldown.resumeAt, performance.now() + milliseconds)
          scheduleDrain()
        }
      },
    }
  }

  function scheduleDrain(): void {
    if (drainScheduled) return
    drainScheduled = true
    queueMicrotask(drain)
  }

  function drain(): void {
    drainScheduled = false
    clearTimeout(timer)
    let wakeAt = Infinity
    for (const request of pending) {
      const { group, cooldown, deadline } = request
      const now = performance.now()
      const readyAt = Math.max(ungrouped.resumeAt, group.resumeAt, cooldown.resumeAt, group.nextStartAt)
      if (deadline && Math.max(now, readyAt) >= deadline.at) {
        pending.delete(request)
        request.reject(deadline.reason)
        continue
      }
      if (active < concurrency && group.active < group.maxConcurrent) {
        if (readyAt <= now) {
          pending.delete(request)
          group.active += 1
          active += 1
          group.nextStartAt = now + group.minIntervalMs
          request.admit()
          continue
        }
        wakeAt = Math.min(wakeAt, readyAt)
      }
      if (deadline) wakeAt = Math.min(wakeAt, deadline.at)
    }
    if (Number.isFinite(wakeAt)) {
      const waitMs = Math.min(Math.max(1, wakeAt - performance.now()), MAX_TIMER_MS)
      timer = setTimeout(drain, waitMs)
    }
  }
}

export function assertRequestLimits(limits: Readonly<Record<string, PipelineRequestLimit>> | undefined): void {
  if (limits === undefined) return
  if (typeof limits !== 'object' || limits === null || Array.isArray(limits)) {
    throw new Error('requestLimits must map request group ids to limit options.')
  }
  for (const [id, limit] of Object.entries(limits)) {
    if (!GROUP_ID.test(id)) throw new Error('Request group ids must be 1 to 128 letters, digits, underscores, dots, colons or hyphens, starting with a letter or digit.')
    if (typeof limit !== 'object' || limit === null || Array.isArray(limit)) {
      throw new Error(`requestLimits.${id} must be a limit options object.`)
    }
    if (limit.maxConcurrent !== undefined && (!Number.isSafeInteger(limit.maxConcurrent) || limit.maxConcurrent < 1)) {
      throw new Error(`requestLimits.${id}.maxConcurrent must be a positive integer.`)
    }
    if (limit.minIntervalMs !== undefined && (!Number.isSafeInteger(limit.minIntervalMs) || limit.minIntervalMs < 0)) {
      throw new Error(`requestLimits.${id}.minIntervalMs must be a nonnegative integer.`)
    }
  }
}

function createGroup(limit: PipelineRequestLimit, concurrency: number): RequestGroup {
  return {
    active: 0,
    maxConcurrent: limit.maxConcurrent ?? concurrency,
    minIntervalMs: limit.minIntervalMs ?? 0,
    nextStartAt: 0,
    resumeAt: 0,
    cooldowns: new Map(),
  }
}

async function invoke<T>(operation: () => Promise<T>): Promise<T> {
  return operation()
}
