import { Cause, Context, Effect, Exit, Schema, Scope, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from 'effect/http'

import { type HttpError, RequestError } from './errors.js'
import { isOperationLabel, RequestRejected, type NativeRequests, type RequestOptions } from './source-context.js'
import type { FailureClass, Fetch } from './types.js'

export class Requests extends Context.Service<Requests, NativeRequests>()('@chkit/plugin-sync/Requests') {}

export const inRequest = Context.Reference('@chkit/plugin-sync/inRequest', { defaultValue: () => false })
export const requestDiagnostic = Context.Service<RequestError>('@chkit/plugin-sync/requestDiagnostic')

type Replay = Pick<RequestOptions<never>, 'replay'>
type PromiseCall<A> = (signal: AbortSignal, fetch: Fetch) => Promise<A>
type DefaultOptions = Replay & { status?: 'manual'; classify?: never; mapError?: never }
type MappedOptions<E> = Replay & { status?: 'manual'; classify?: never; mapError: (cause: unknown) => E }

export function request<A>(label: string, options: DefaultOptions, call: PromiseCall<A>): Effect.Effect<A, RequestError, Requests>
export function request<A, E>(label: string, options: MappedOptions<E> | RequestOptions<E>, call: PromiseCall<A>): Effect.Effect<A, E, Requests>
export function request<A, E>(label: string, options: DefaultOptions | MappedOptions<E> | RequestOptions<E>, call: PromiseCall<A>) {
  return runRequest<A, RequestError | E>((services, signal) => {
    if (options.classify) return services.request(label, options, call, signal)
    let observed: RequestError | undefined
    return services.request(label, {
      replay: options.replay,
      classify: (cause) => {
        const facts = observed ?? promiseDiagnostic(label, RequestError.from(cause))
        const error = options.mapError ? options.mapError(cause) : facts
        return { error, classification: facts.classification, diagnostic: facts }
      },
    }, (attempt, fetch) => {
      observed = undefined
      return call(attempt, fetch)
    }, signal, {
      scoped: false,
      check(response) {
        if (response.ok) return
        observed = RequestError.fromResponse(response)
        if (options.status !== 'manual' || response.status < 400) throw observed
      },
    })
  })
}

function promiseDiagnostic(label: string, facts: RequestError): RequestError {
  if (facts.status !== undefined) return facts
  const safe = facts.classification
  const diagnostic = new RequestError(safe, undefined, facts.retryAfterMs)
  const operation = isOperationLabel(label) ? `${label}, ` : ''
  diagnostic.message = `Sync request failed (${operation}${safe.kind}).`
  return diagnostic
}

export function fetchRequest(url: string | URL, init: RequestInit | undefined, options: Replay) {
  return runRequest<Response, HttpError | RequestError>((services, signal) => services.fetchRequest(url, init, options, signal))
}

type Provided = HttpClient.HttpClient | Scope.Scope
type AttemptOptions<E> = Replay & {
  classify?: (error: NoInfer<E>, facts: RequestError) => FailureClass | { kind: 'rate_limited'; retryAfterMs?: number }
}

export function requestEffect<A, E, R>(
  label: string, options: AttemptOptions<E> & { status: 'manual' }, program: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, Requests | Exclude<R, Provided>>
export function requestEffect<A, E, R>(
  label: string, options: AttemptOptions<E> & { status?: never }, program: Effect.Effect<A, E, R>,
): Effect.Effect<A, Exclude<E, HttpClientError.HttpClientError> | RequestError, Requests | Exclude<R, Provided>>
export function requestEffect<A, E, R>(
  label: string, options: AttemptOptions<E> & { status?: 'manual' }, program: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | RequestError, Requests | Exclude<R, Provided>> {
  return Effect.gen(function* () {
    const services = yield* Requests
    if (yield* inRequest) return yield* nestedRequest()
    const context = yield* Effect.context<Exclude<R, Provided>>()
    const run = Effect.runPromiseExitWith(context)
    return yield* Effect.callback<A, E | RequestError>(function(resume, interrupt) {
      let bodyFailed = false
      let active: Promise<Exit.Exit<A, E>> | undefined
      const scheduled = services.request(label, {
        replay: options.replay,
        classify: (failure) => {
          if (!(failure instanceof AttemptFailure)) throw failure
          return { error: failure, classification: failure.diagnostic.classification, diagnostic: failure.diagnostic }
        },
      }, async (signal, fetch) => {
        bodyFailed = false
        const attempt = makeAttempt(program, fetch, options.status === 'manual')
        active = run(attempt.effect as Effect.Effect<A, E, Exclude<R, Provided>>, { signal, scheduler: this })
        const exit = await active
        if (Exit.isSuccess(exit)) return exit.value
        signal.throwIfAborted()
        const reason = exit.cause.reasons[0]
        if (!reason || !Cause.isFailReason(reason) || Cause.hasDies(exit.cause) || Cause.hasInterrupts(exit.cause)) {
          throw new AttemptFailure(exit.cause, new RequestError({ kind: 'unknown' }))
        }
        const error = reason.error
        const facts = attempt.facts(error, bodyFailed)
        const decision = options.classify?.(error, facts) ?? facts.classification
        const classification: FailureClass = decision.kind === 'rate_limited'
          ? { kind: 'rate_limited', retryAfterMs: decision.retryAfterMs ?? facts.retryAfterMs }
          : decision
        const delay = classification.kind === 'rate_limited' ? classification.retryAfterMs : facts.retryAfterMs
        const diagnostic = new RequestError(classification, facts.status, delay)
        if (!bodyFailed && (Schema.isSchemaError(error) || HttpClientError.isHttpClientError(error))) {
          describeDecodeFailure(diagnostic)
        }
        const cause = options.status ? exit.cause : Cause.map(exit.cause, (e) => HttpClientError.isHttpClientError(e) ? diagnostic : e)
        throw new AttemptFailure<E | RequestError>(cause, diagnostic)
      }, interrupt, { scoped: true, onBodyFailure: () => { bodyFailed = true } })
      void scheduled.then((value) => resume(Effect.succeed(value)), (failure: unknown) => {
        if (failure instanceof RequestRejected && failure.error instanceof AttemptFailure) {
          resume(reject(failure.error.cause, failure.error.diagnostic))
        } else {
          resume(Effect.die(failure))
        }
      })
      // Queue cancellation rejects immediately. Keep reader resources alive until the attempt unwinds.
      return Effect.promise(async () => { await active })
    })
  })
}

function describeDecodeFailure(diagnostic: RequestError) {
  const status = diagnostic.status
  if (status !== undefined && status >= 200 && status < 300) {
    diagnostic.message = `Sync could not decode the HTTP ${status} response.`
  }
}

export function readerFailure(failure: unknown) {
  if (Schema.isSchemaError(failure)) return new Error('The native Sync reader failed schema validation.')
  if (!HttpClientError.isHttpClientError(failure)) return failure
  const diagnostic = new RequestError({ kind: 'unknown' }, failure.response?.status)
  describeDecodeFailure(diagnostic)
  return diagnostic
}

class RequestUsageError extends Error {}

class AttemptFailure<E> {
  constructor(readonly cause: Cause.Cause<E>, readonly diagnostic: RequestError) {}
}

function makeAttempt<A, E, R>(program: Effect.Effect<A, E, R>, fetch: Fetch, manual: boolean) {
  let observed: RequestError | undefined
  let sent = false
  let open = true
  const transport = async (input: string | URL | Request, init?: RequestInit) => {
    if (input instanceof Request) throw new Error('Expected a URL from FetchHttpClient.')
    const response = await fetch(input, init).catch((cause: unknown) => {
      observed = RequestError.from(cause)
      throw cause
    })
    observed = RequestError.fromResponse(response)
    return response
  }
  const effect = Effect.gen(function* () {
    const scope = yield* Effect.scope
    const client = HttpClient.withScope(yield* HttpClient.HttpClient)
    const checked = manual ? HttpClient.filterStatus(client, (status) => (status >= 200 && status < 300) || status >= 400) : HttpClient.filterStatusOk(client)
    const bound = HttpClient.transformResponse(checked, (send) => Effect.suspend(() => {
      if (!open) return Effect.die(new RequestUsageError('The Sync request attempt has ended.'))
      if (sent) return Effect.die(new RequestUsageError('Send only one request per requestEffect attempt. Disable client retries and redirects.'))
      sent = true
      return send.pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provideService(FetchHttpClient.Fetch, transport as typeof globalThis.fetch),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      )
    }))
    const value = yield* program.pipe(
      Effect.provideService(HttpClient.HttpClient, bound),
      Effect.provideService(inRequest, true),
      Effect.ensuring(Effect.sync(() => { open = false })),
    )
    if (value instanceof Response || value instanceof ReadableStream || Stream.isStream(value) || HttpClient.isHttpClient(value)
      || (typeof value === 'object' && value !== null && HttpClientResponse.TypeId in value)) {
      return yield* Effect.die(new RequestUsageError('Decode the response inside requestEffect.'))
    }
    return value
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.scoped)
  return {
    effect,
    facts(error: E, bodyFailed: boolean) {
      if (bodyFailed && observed?.status !== undefined && observed.status >= 200 && observed.status < 300) {
        return new RequestError({ kind: 'transient' }, observed.status, observed.retryAfterMs)
      }
      if (observed) return observed
      if (HttpClientError.isHttpClientError(error)) {
        return error.reason._tag === 'TransportError' ? RequestError.from(error.reason.cause) : new RequestError({ kind: 'permanent' })
      }
      return RequestError.from(error)
    },
  }
}

function runRequest<A, E>(call: (services: NativeRequests, signal: AbortSignal) => Promise<A>) {
  return Effect.gen(function* () {
    if (yield* inRequest) return yield* nestedRequest()
    const services = yield* Requests
    return yield* Effect.tryPromise({
      try: (signal) => call(services, signal),
      catch: (cause) => cause,
    }).pipe(Effect.catch((cause) =>
      cause instanceof RequestRejected
        ? cause.diagnostic ? reject(Cause.fail(cause.error as E), cause.diagnostic) : Effect.fail(cause.error as E)
        : Effect.die(cause),
    ))
  })
}

function reject<E>(cause: Cause.Cause<E>, diagnostic: RequestError) {
  if (!cause.reasons.every(Cause.isFailReason)) return Effect.failCause(cause)
  return Effect.failCause(Cause.annotate(cause, Context.make(requestDiagnostic, diagnostic)))
}

function nestedRequest() {
  return Effect.die(new RequestUsageError('Cannot schedule a request from inside another request.'))
}
