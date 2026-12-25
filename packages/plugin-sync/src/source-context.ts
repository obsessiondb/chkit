import { AsyncLocalStorage } from 'node:async_hooks'

import { abortable } from './abortable.js'
import { describeError, HttpError, markTransportError, RequestError } from './errors.js'
import type { RequestQueue } from './request-queue.js'
import { runAttempt } from './retry.js'
import type { AttemptOptions, FailureClass, Fetch, RetryContext, RetryOptions, SourceContext } from './types.js'

const REQUEST_TIMEOUT_MS = 30_000
const insideAttempt = new AsyncLocalStorage<AttemptFrame>()
export const nativeRequests = Symbol('nativeRequests')

export interface RequestOptions<E> {
  replay: 'safe' | 'never'
  classify: (cause: unknown) => { error: E; classification: FailureClass }
  mapError?: never
}

export class RequestRejected<E> extends Error {
  readonly error: E

  constructor(error: E, readonly diagnostic?: RequestError) {
    super(diagnostic?.message ?? describeError(error))
    this.error = error
  }
}

type NativeTransport = { scoped: true; onBodyFailure: () => void } | { scoped: false; check: (response: Response) => void }

interface NativeOptions<E> {
  replay: 'safe' | 'never'
  classify: (cause: unknown) => { error: E; classification: FailureClass; diagnostic?: RequestError }
}

export interface NativeRequests {
  request<T, E>(label: string, options: NativeOptions<E>, call: (signal: AbortSignal, fetch: Fetch) => Promise<T>, signal?: AbortSignal, transport?: NativeTransport): Promise<T>
  fetchRequest(url: string | URL, init: RequestInit | undefined, options: Pick<RequestOptions<unknown>, 'replay'>, signal?: AbortSignal): Promise<Response>
}

export interface SourceServicesInput {
  signal: AbortSignal
  fetch: Fetch
  retry: RetryOptions
  queue: RequestQueue
  oneFetchPerAttempt?: boolean
  beforeRequest?: () => void
  requestTimeoutMs?: number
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
    input.beforeRequest?.()
    return runAttempt(() => inFrame(owner, legacy, operation), input.retry, {
      signal: requestSignal,
      queue: input.queue,
      replay: options?.replay,
      classify: options?.classify,
      onRetry: (context, retryAfterMs) => input.onRetry(context, retryAfterMs, legacy && options?.label ? { label: safeRequestLabel(options.label, false) } : options),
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
    fetch: (url, init) => attempt((requestSignal) => fetchResponse(input.fetch, url, init, requestSignal), { label: 'request' }),
    [nativeRequests]: {
      request(label, options, call, interrupt, transport) {
        if (insideAttempt.getStore()) return Promise.reject(new Error('Cannot schedule a request from inside another request.'))
        const requestSignal = interrupt ? AbortSignal.any([signal, interrupt]) : signal
        return schedule((frame) => runNativeAttempt(input, frame, requestSignal, options.replay, transport, call), requestSignal, false, {
          label: safeRequestLabel(label, !transport), replay: options.replay, classify: (cause) => {
            const { error, classification, diagnostic } = options.classify(cause)
            return { error: new RequestRejected(error, transport ? diagnostic : undefined), classification }
          },
        })
      },
      fetchRequest(url, init, options, interrupt) {
        if (insideAttempt.getStore()) return Promise.reject(new Error('Cannot schedule a request from inside another request.'))
        const requestSignal = AbortSignal.any([signal, ...(interrupt ? [interrupt] : []), ...(init?.signal ? [init.signal] : [])])
        const manual = options.replay === 'never' || input.oneFetchPerAttempt
        return schedule(() => fetchResponse(input.fetch, url, manual ? { ...init, redirect: 'manual' } : init, requestSignal), requestSignal, false, {
          ...options, label: 'request', classify: (cause) => {
            const diagnostic = RequestError.from(cause)
            return { error: new RequestRejected(cause instanceof HttpError ? cause : diagnostic, diagnostic), classification: diagnostic.classification }
          },
        })
      },
    },
  }
}

async function runNativeAttempt<T>(
  input: SourceServicesInput,
  frame: AttemptFrame,
  requestSignal: AbortSignal,
  replay: 'safe' | 'never',
  transport: NativeTransport | undefined,
  call: (signal: AbortSignal, fetch: Fetch) => Promise<T>,
) {
  const ended = new AbortController()
  const attemptSignal = AbortSignal.any([requestSignal, ended.signal])
  const single = transport !== undefined || input.oneFetchPerAttempt || replay === 'never'
  let fetched = false
  let release: (() => Promise<void>) | undefined
  const fetch: Fetch = (url, init) => {
    if (single && fetched) return Promise.reject(new Error('This request may use its bound fetch only once per attempt.'))
    fetched = true
    const signal = transportSignal(attemptSignal, init, input.requestTimeoutMs)
    const send = () => delegate(frame, async () => {
      signal.throwIfAborted()
      const response = await sendRequest(input.fetch, url, { ...init, ...(single && { redirect: 'manual' }), signal })
      if (signal.aborted) {
        await discardBody(response)
        signal.throwIfAborted()
      }
      if (transport?.scoped) {
        if (!response.body) return response
        const scoped = scopeBody(response, response.body, signal, transport.onBodyFailure)
        release = scoped.cancel
        return scoped.response
      }
      try {
        transport?.check(response)
        await bufferResponse(response)
        return response
      } catch (cause) {
        await discardBody(response)
        throw cause
      }
    })
    return transport?.scoped ? abortable(send, signal) : send()
  }
  try {
    return await call(attemptSignal, fetch)
  } catch (cause) {
    ended.abort(cause)
    throw cause
  } finally {
    if (transport?.scoped) {
      ended.abort()
      await release?.()
    }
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

// A decoder can lock its stream and then be interrupted. Keep a handle on the source
// so even transports that ignore abort after headers cannot outlive the permit.
function scopeBody(response: Response, body: NonNullable<Response['body']>, signal: AbortSignal, onFailure: () => void) {
  let complete = false
  const reader = body.getReader()
  let closing: Promise<void> | undefined
  const cancel = () => closing ??= reader.cancel().catch(() => undefined)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener('abort', () => {
        if (!complete && !closing && signal.reason?.name === 'TimeoutError') onFailure()
        controller.error(signal.reason)
        void cancel()
      }, { once: true })
    },
    async pull(controller) {
      const chunk = await reader.read().catch((cause) => {
        if (!signal.aborted && !closing) onFailure()
        throw cause
      })
      if (signal.aborted || closing) return
      complete = chunk.done
      if (chunk.done) controller.close()
      else controller.enqueue(chunk.value)
    },
    cancel,
  }, { highWaterMark: 0 })
  const scoped = new Response(stream, response)
  Object.defineProperty(scoped, 'url', { value: response.url })
  return { response: scoped, cancel }
}

// Preserve the original Response without also allocating a contiguous copy of its body.
async function bufferResponse(response: Response) {
  const reader = response.clone().body?.getReader()
  if (!reader) return
  try {
    while (true) {
      if ((await reader.read()).done) break
    }
  } finally {
    reader.releaseLock()
  }
}

async function discardBody(response: Response) {
  if (response.body && !response.body.locked) await response.body.cancel().catch(() => undefined)
}

async function fetchResponse(fetch: Fetch, url: string | URL, init: RequestInit | undefined, signal: AbortSignal): Promise<Response> {
  const requestSignal = transportSignal(signal, init)
  requestSignal.throwIfAborted()
  const response = await sendRequest(fetch, url, { ...init, signal: requestSignal })
  if (!response.ok) throw await HttpError.fromResponse(response)
  await bufferResponse(response)
  return response
}

async function sendRequest(fetch: Fetch, url: string | URL, init: RequestInit) {
  try {
    return await fetch(url, init)
  } catch (cause) {
    if (!init.signal?.aborted || cause !== init.signal.reason) markTransportError(cause)
    throw cause
  }
}

function transportSignal(signal: AbortSignal, init?: RequestInit, timeout = REQUEST_TIMEOUT_MS) {
  return AbortSignal.any([signal, AbortSignal.timeout(timeout), ...(init?.signal ? [init.signal] : [])])
}

export function isOperationLabel(label: string): boolean {
  return typeof label === 'string' && label.length <= 64 && /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+$/.test(label)
}

function safeRequestLabel(label: string, allowRoute: boolean): string {
  const route = /^[A-Z]{3,8} \/(?!\/)[\w./{}-]*$/
  return isOperationLabel(label) || (allowRoute && typeof label === 'string' && label.length <= 64 && route.test(label)) ? label : 'request'
}
