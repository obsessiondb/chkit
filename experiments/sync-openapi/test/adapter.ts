import { HttpError } from '@chkit/plugin-sync'
import { Sync as Pinned, type FailureClass, type Requests } from '@chkit/plugin-sync/effect'
import { type Context, Data, Effect, Result, type Scope } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'

export class RequestError extends Data.TaggedError('RequestError') {}

interface Facts {
  status?: number
  retryAfterMs?: number
  classification: FailureClass
}

type Remaining<R> = Exclude<R, HttpClient.HttpClient | Scope.Scope>

function requestEffect<A, E, R>(
  label: string,
  options: {
    replay: 'safe' | 'never'
    status?: 'manual'
    classify?: (error: E, facts: Facts) => FailureClass
  },
  program: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | RequestError, Requests | Remaining<R>> {
  return Effect.contextWith((context: Context.Context<Remaining<R>>) =>
    Pinned.request<A, E | RequestError>(label, {
      replay: options.replay,
      classify: (cause) => cause instanceof Rejected
        ? cause
        : { error: new RequestError(), classification: Pinned.classifyFailure(cause) },
    }, async (signal, fetch) => {
      let response: Response | undefined
      let started = false
      const bound: typeof globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
        if (url instanceof Request || started) throw new Error('Expected one URL per attempt')
        started = true
        response = await fetch(url, { ...init, redirect: 'manual' })
        return response
      }, { preconnect() {} })
      const attempt = program.pipe(
        Effect.updateService(HttpClient.HttpClient, options.status === 'manual' ? (client) => client : HttpClient.filterStatusOk),
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, bound),
        Effect.scoped,
        Effect.result,
      )
      try {
        // TypeScript does not collapse Effect's nested Exclude types.
        const run = Effect.runPromiseWith(context)
        const result = await run(attempt as Effect.Effect<Result.Result<A, E>, never, Remaining<R>>, { signal })
        if (Result.isSuccess(result)) return result.success
        const observed = facts(response)
        throw new Rejected(result.failure, options.classify?.(result.failure, observed) ?? observed.classification)
      } finally {
        if (response && !response.bodyUsed) await response.body?.cancel()
      }
    }))
}

export const Sync: typeof Pinned & { requestEffect: typeof requestEffect } = { ...Pinned, requestEffect }

class Rejected<E> {
  constructor(readonly error: E, readonly classification: FailureClass) {}
}

function facts(response?: Response): Facts {
  if (!response) return { classification: { kind: 'unknown' } }
  const http = HttpError.withStatus(response, response.status)
  return { status: http.status, retryAfterMs: http.retryAfterMs, classification: Pinned.classifyFailure(http) }
}
