import type { Fetch } from '@chkit/plugin-sync'
import { Requests } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'
import { createRequestQueue } from '../../../packages/plugin-sync/src/request-queue.js'
import { createSourceServices, nativeRequests } from '../../../packages/plugin-sync/src/source-context.js'
import { base } from '../provider.js'

export function fixture(...responses: Response[]) {
  const requests: Request[] = []
  const retry = Promise.withResolvers<void>()
  const retries: (number | undefined)[] = []
  const fetch: Fetch = async (url, init) => {
    if (new URL(url).origin !== base) throw new Error('Fixture origin required')
    requests.push(new Request(String(url), init))
    const response = responses.shift()
    if (!response) throw new Error('Unexpected fetch')
    return response
  }
  const services = createSourceServices({
    signal: new AbortController().signal, fetch, queue: createRequestQueue(1), oneFetchPerAttempt: true,
    retry: { retries: 1, minTimeout: 1, randomize: false, maxRetryTime: 2500 },
    onRetry: (_, ms) => { retries.push(ms); retry.resolve() },
  })
  function run<A, E>(program: Effect.Effect<A, E, Requests>, signal?: AbortSignal) {
    return Effect.runPromise(program.pipe(Effect.provideService(Requests, services[nativeRequests]), Effect.result), { signal })
  }
  return { fetch, requests, retries, retrying: retry.promise, run }
}
