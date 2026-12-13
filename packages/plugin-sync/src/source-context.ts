import { AsyncLocalStorage } from 'node:async_hooks'

import { classifyFailure, describeError, HttpError } from './errors.js'
import type { RequestQueue } from './request-queue.js'
import { runAttempt } from './retry.js'
import type { AttemptOptions, FailureClass, Fetch, RetryContext, RetryOptions, SourceContext } from './types.js'

const REQUEST_TIMEOUT_MS = 30_000
const insideAttempt = new AsyncLocalStorage<AttemptFrame>()
export const nativeRequests = Symbol('nativeRequests')

export interface RequestOptions<E> {
  replay: 'safe' | 'never'
  classify: (cause: unknown) => { error: E; classification: FailureClass }
}

export class RequestRejected<E> extends Error {
  readonly error: E

  constructor(error: E) {
    super(describeError(error))
    this.error = error
  }
}

export interface NativeRequests {
  request<T, E>(label: string, options: RequestOptions<E>, call: (signal: AbortSignal, fetch: Fetch) => Promise<T>, signal?: AbortSignal): Promise<T>
  fetchRequest(url: string | URL, init: RequestInit | undefined, options: Pick<RequestOptions<unknown>, 'replay'>, signal?: AbortSignal): Promise<Response>
}

export interface SourceServicesInput {
  signal: AbortSignal
  fetch: Fetch
  retry: RetryOptions
  queue: RequestQueue
  oneFetchPerAttempt?: boolean
  onRetry: (context: RetryContext, retryAfterMs: number | undefined, options: AttemptOptions | undefined) => Promise<void> | void
}

interface AttemptFrame {
  owner: object
  legacy: boolean
  open: boolean
  child: Promise<unknown> | undefined
}

export function createSourceServices(input: SourceServicesInput): SourceContext & { [nativeRequests]: NativeRequests } {
  const { signal } = input
  const owner = {}

  function schedule<T>(operation: (frame: AttemptFrame) => Promise<T>, requestSignal: AbortSignal, legacy: boolean, options?: AttemptOptions & Partial<RequestOptions<unknown>>): Promise<T> {
    return runAttempt(() => inFrame(owner, legacy, operation), input.retry, {
      signal: requestSignal,
      queue: input.queue,
      replay: options?.replay,
      classify: options?.classify,
      onRetry: (context, retryAfterMs) => input.onRetry(context, retryAfterMs, options),
    })
  }

  const attempt: SourceContext['attempt'] = (operation, options) => {
    if (signal.aborted) return Promise.reject(signal.reason)
    const parent = insideAttempt.getStore()
    if (!parent) return schedule(() => operation(signal), signal, true, options)
    if (parent.owner !== owner || !parent.legacy) return Promise.reject(new Error('Cannot schedule a request from inside another request.'))
    return delegate(parent, () => {
      signal.throwIfAborted()
      return inFrame(owner, true, () => operation(signal))
    })
  }

  return {
    signal,
    attempt,
    fetch: (url, init) => attempt((requestSignal) => fetchResponse(input.fetch, url, init, requestSignal), { label: requestLabel(url, init) }),
    [nativeRequests]: {
      request(label, options, call, interrupt) {
        if (insideAttempt.getStore()) return Promise.reject(new Error('Cannot schedule a request from inside another request.'))
        const requestSignal = interrupt ? AbortSignal.any([signal, interrupt]) : signal
        return schedule(async (frame) => {
          const ended = new AbortController()
          const attemptSignal = AbortSignal.any([requestSignal, ended.signal])
          let fetched = false
          const fetch: Fetch = (url, init) => delegate(frame, async () => {
            if (input.oneFetchPerAttempt && fetched) {
              throw new Error('A request in a named quota group may use its bound fetch only once per attempt.')
            }
            fetched = true
            const response = await fetchTransport(input.fetch, url, init, attemptSignal)
            await response.clone().arrayBuffer()
            return response
          })
          try {
            return await call(attemptSignal, fetch)
          } catch (cause) {
            ended.abort(cause)
            throw cause
          }
        }, requestSignal, false, {
          label: safeRequestLabel(label), replay: options.replay, classify: (cause) => {
            const { error, classification } = options.classify(cause)
            return { error: new RequestRejected(error), classification }
          },
        })
      },
      fetchRequest(url, init, options, interrupt) {
        if (insideAttempt.getStore()) return Promise.reject(new Error('Cannot schedule a request from inside another request.'))
        const requestSignal = AbortSignal.any([signal, ...(interrupt ? [interrupt] : []), ...(init?.signal ? [init.signal] : [])])
        return schedule(() => fetchResponse(input.fetch, url, init, requestSignal), requestSignal, false, {
          ...options, label: requestLabel(url, init), classify: (cause) => ({ error: new RequestRejected(cause), classification: classifyFailure(cause) }),
        })
      },
    },
  }
}

async function inFrame<T>(owner: object, legacy: boolean, operation: (frame: AttemptFrame) => Promise<T>): Promise<T> {
  const frame: AttemptFrame = { owner, legacy, open: true, child: undefined }
  try {
    return await insideAttempt.run(frame, operation, frame)
  } finally {
    frame.open = false
    // Detached child IO still owns this permit until it settles.
    await frame.child?.catch(() => undefined)
  }
}

function delegate<T>(frame: AttemptFrame, operation: () => Promise<T>): Promise<T> {
  if (!frame.open) return Promise.reject(new Error('Request attempt has ended.'))
  if (frame.child) return Promise.reject(new Error('Concurrent requests inside one attempt are unsupported.'))
  const child = Promise.resolve().then(operation)
  frame.child = child
  const clear = () => { frame.child = undefined }
  void child.then(clear, clear)
  return child
}

async function fetchResponse(fetch: Fetch, url: string | URL, init: RequestInit | undefined, signal: AbortSignal): Promise<Response> {
  const response = await fetchTransport(fetch, url, init, signal)
  if (!response.ok) throw await HttpError.fromResponse(response)
  await response.clone().arrayBuffer()
  return response
}

function fetchTransport(fetch: Fetch, url: string | URL, init: RequestInit | undefined, signal: AbortSignal): Promise<Response> {
  const signals = [signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(init?.signal ? [init.signal] : [])]
  const requestSignal = AbortSignal.any(signals)
  requestSignal.throwIfAborted()
  return fetch(url, { ...init, signal: requestSignal })
}

function requestLabel(url: string | URL, init: RequestInit | undefined): string {
  return `${init?.method ?? 'GET'} ${new URL(url).pathname}`
}

function safeRequestLabel(label: string): string {
  const operation = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+$/
  const route = /^[A-Z]{3,8} \/(?!\/)[\w./{}-]*$/
  return label.length <= 64 && (operation.test(label) || route.test(label)) ? label : 'request'
}
