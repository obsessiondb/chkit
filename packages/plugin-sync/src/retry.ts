import pRetry, { AbortError } from 'p-retry'

import { classifyFailure, FetchFailure } from './errors.js'
import type { RequestQueue } from './request-queue.js'
import type { FailureClass, RetryContext, RetryOptions } from './types.js'

const DEFAULT_RETRY = {
  retries: 5,
  minTimeout: 1000,
  maxTimeout: 60_000,
  randomize: true,
  maxRetryTime: 10 * 60_000,
}

interface AttemptEnv {
  signal: AbortSignal
  queue?: RequestQueue
  replay?: 'safe' | 'never'
  classify?: (cause: unknown) => { error: unknown; classification: FailureClass }
  onRetry: (context: RetryContext, retryAfterMs: number | undefined) => Promise<void> | void
}

/**
 * p-retry owns retry budgets and backoff; this adapter adds failure classification.
 * Publish Retry-After while holding the permit, before a sibling can enter.
 */
export function runAttempt<T>(
  operation: (attemptNumber: number) => Promise<T>,
  policy: RetryOptions,
  env: AttemptEnv
): Promise<T> {
  const options = { ...DEFAULT_RETRY, ...definedOptions(policy) }
  const deadline = performance.now() + options.maxRetryTime
  let previous: FetchFailure | undefined

  return pRetry(async (attemptNumber) => {
    env.signal.throwIfAborted()
    const execute = async () => {
      try {
        return await operation(attemptNumber)
      } catch (cause) {
        env.signal.throwIfAborted()
        const { error, classification } = env.classify?.(cause) ?? { error: cause, classification: classifyFailure(cause) }
        const failure = new FetchFailure(error, classification)
        const delay = rateLimitDelay(classification)
        if (delay !== undefined) env.queue?.pauseFor(delay)
        previous = failure
        if (env.replay === 'never' || !isTransient(classification)) throw new AbortError(failure)
        throw failure
      }
    }
    const expiry = previous && Number.isFinite(deadline) ? { at: deadline, reason: new AbortError(previous) } : undefined
    if (expiry && performance.now() >= deadline) throw expiry.reason
    return env.queue ? env.queue.run(execute, env.signal, expiry) : execute()
  }, {
    ...options,
    signal: env.signal,
    shouldConsumeRetry: ({ error }) => !(error instanceof FetchFailure && isScheduledByProvider(error.classification, options.minTimeout)),
    shouldRetry: async ({ error, ...context }) => {
      env.signal.throwIfAborted()
      if (!(error instanceof FetchFailure)) return false
      const retryAfterMs = rateLimitDelay(error.classification)
      if (performance.now() + (retryAfterMs ?? 0) > deadline) return false
      await env.onRetry({ ...context, error }, retryAfterMs)
      return true
    },
  }).catch((error: unknown) => {
    env.signal.throwIfAborted()
    throw error instanceof FetchFailure ? error.cause : error
  })
}

function definedOptions(policy: RetryOptions): RetryOptions {
  return Object.fromEntries(Object.entries(policy).filter(([, value]) => value !== undefined))
}

function isScheduledByProvider(classification: FailureClass, minTimeout: number): boolean {
  const delay = rateLimitDelay(classification)
  return delay !== undefined && delay >= minTimeout
}

function rateLimitDelay(classification: FailureClass): number | undefined {
  const delay = classification.kind === 'rate_limited' ? classification.retryAfterMs : undefined
  return delay !== undefined && Number.isFinite(delay) && delay >= 0 ? delay : undefined
}

function isTransient(classification: FailureClass): boolean {
  return classification.kind === 'transient' || classification.kind === 'rate_limited'
}
