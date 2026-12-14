import { type Fetch, type PipelineDefinition, runIngestion, selectStreams } from '@chkit/plugin-sync'
import { createMemoryDestination, createMemoryJournal } from '@chkit/plugin-sync/testing'

export const cutoff = new Date('2026-02-01T00:00:00Z')

export function fixture(pipeline: PipelineDefinition, respond: Fetch) {
  const destination = createMemoryDestination()
  const journal = createMemoryJournal()
  const calls: URL[] = []
  const controller = new AbortController()
  const fetch: Fetch = (input, init) => {
    const url = new URL(input)
    if (url.origin !== 'https://fixture.invalid') throw new Error('Unexpected origin')
    calls.push(url)
    return respond(url, init)
  }
  const run = (now = cutoff) => runIngestion({
    selected: selectStreams([pipeline], []),
    backfill: undefined,
  }, {
    destination, journal, fetch, signal: controller.signal, now: () => now,
    retry: { retries: 1, minTimeout: 1, maxTimeout: 1, randomize: false, maxRetryTime: 3000 },
  })
  return { run, destination, journal, calls, controller }
}
