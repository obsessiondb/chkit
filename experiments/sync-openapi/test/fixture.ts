import { definePipeline, type Fetch, rawTable, runIngestion, selectStreams } from '@chkit/plugin-sync'
import { type Requests, Sync } from '@chkit/plugin-sync/effect'
import { createMemoryDestination, createMemoryJournal } from '@chkit/plugin-sync/testing'
import { Effect, type Result } from 'effect'
import { base } from '../provider.js'

type Reply = Response | Error | ((init: RequestInit) => Promise<Response>)

export function fixture(...responses: Reply[]) {
  const requests: Request[] = []
  const retry = Promise.withResolvers<void>()
  const retries: (number | undefined)[] = []
  const journal = createMemoryJournal()
  const clock = new Date('2026-01-01T00:00:00Z')
  const append = journal.append.bind(journal)
  journal.append = async events => {
    await append(events)
    for (const event of events) {
      if (event.eventKind !== 'retry_scheduled') continue
      retries.push(event.retryAt ? event.retryAt.getTime() - clock.getTime() : undefined)
      retry.resolve()
    }
  }
  const fetch: Fetch = async (url, init = {}) => {
    if (new URL(url).origin !== base) throw new Error('Fixture origin required')
    requests.push(new Request(String(url), init))
    const response = responses.shift()
    if (!response) throw new Error('Unexpected fetch')
    if (response instanceof Error) throw response
    return typeof response === 'function' ? response(init) : response
  }
  async function run<A, E>(program: Effect.Effect<A, E, Requests>, signal?: AbortSignal) {
    let result: Result.Result<A, E> | undefined
    const stream = Sync.defineStream({
      id: 'probe', destination: rawTable({ database: 'demo', name: 'probe' }),
      read: () => Effect.gen(function* () { result = yield* Effect.result(program) }),
    })
    const selected = selectStreams([definePipeline({ id: 'demo', streams: [stream] })], [])
    const execution = await runIngestion({ selected, backfill: undefined }, {
      journal, destination: createMemoryDestination(), now: () => clock, fetch, signal,
      retry: { retries: 1, minTimeout: 1, randomize: false, maxRetryTime: 45000 },
    })
    if (!execution.ok || !result) throw new Error(JSON.stringify(execution.streams))
    return result
  }
  return { fetch, requests, retries, retrying: retry.promise, run, journal }
}
