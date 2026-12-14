import { type Fetch, HttpError } from '@chkit/plugin-sync'
import { type FailureClass, Sync } from '@chkit/plugin-sync/effect'
import { Cause, Data, Effect, Exit, Option, type Scope } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'

type Replay = { replay: 'safe' | 'never' }
interface Facts {
  status?: number
  retryAfterMs?: number
  classification: FailureClass
}

export class RequestError extends Data.TaggedError('RequestError')<Facts> {
  override get message() { return this.status ? `HTTP ${this.status}` : 'Request failed' }
}

export function request<A>(label: string, options: Replay, call: (signal: AbortSignal, fetch: Fetch) => Promise<A>) {
  return Sync.request(label, {
    ...options,
    classify(cause) {
      const classification = Sync.classifyFailure(cause)
      const status = cause instanceof HttpError ? cause.status : undefined
      return { error: new RequestError({ status, classification }), classification }
    },
  }, call)
}

export function requestEffect<A, E, R>(
  label: string,
  options: Replay & { status?: 'manual'; classify?: (error: E, facts: Facts) => FailureClass },
  program: Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const services = yield* Effect.context<Exclude<R, HttpClient.HttpClient | Scope.Scope>>()
    const run = Effect.runPromiseExitWith(services)
    class Attempt extends Error {
      constructor(readonly failure: Cause.Cause<E>, readonly facts: Facts) { super('Operation failed') }
    }
    return yield* Sync.request(label, {
      replay: options.replay,
      classify(cause): { error: Attempt | RequestError; classification: FailureClass } {
        if (!(cause instanceof Attempt)) {
          const classification = Sync.classifyFailure(cause)
          return { error: new RequestError({ classification }), classification }
        }
        const failure = Cause.findErrorOption(cause.failure)
        const classification = Option.isSome(failure)
          ? options.classify?.(failure.value, cause.facts) ?? cause.facts.classification
          : { kind: 'unknown' as const }
        return { error: cause, classification }
      },
    }, async (signal, fetch) => {
      let observed: HttpError | undefined
      const bound = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
        if (input instanceof Request) throw new Error('Expected a URL from FetchHttpClient')
        const response = await fetch(input, { ...init, redirect: 'error' })
        observed = HttpError.withStatus(response, response.status)
        return response
      }, { preconnect() { throw new Error('No network') } })
      const scoped = program.pipe(
        Effect.provideServiceEffect(HttpClient.HttpClient, HttpClient.HttpClient.pipe(
          Effect.map((client) => options.status === 'manual' ? client : HttpClient.filterStatusOk(client)),
        )),
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, bound),
        Effect.scoped,
      ) as Effect.Effect<A, E, Exclude<R, HttpClient.HttpClient | Scope.Scope>>
      const exit = await run(scoped, { signal })
      if (Exit.isSuccess(exit)) return exit.value
      throw new Attempt(exit.cause, {
        status: observed?.status,
        retryAfterMs: observed?.retryAfterMs,
        classification: Sync.classifyFailure(observed ?? Cause.squash(exit.cause)),
      })
    }).pipe(Effect.catch((error): Effect.Effect<never, E | RequestError> => error instanceof Attempt ? Effect.failCause(error.failure) : Effect.fail(error)))
  })
}
