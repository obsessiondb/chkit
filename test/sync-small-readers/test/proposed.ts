import { definePipeline as plainPipeline, HttpError, type PipelineDefinition } from '@chkit/plugin-sync'
import { Sync as Native } from '@chkit/plugin-sync/effect'
import { Data, Effect, Schema } from 'effect'
import { request, requestEffect } from './adapter.js'

export const Sync = { ...Native, definePipeline, requestEffect, getJson, forEachPage }

export class RepeatedCursor extends Data.TaggedError('RepeatedCursor') {
  override get message() { return 'Provider repeated a page cursor' }
}

type Plain = Parameters<typeof plainPipeline>[0]
type Shared<R, E> = Parameters<typeof Native.definePipeline<R, E>>[0]

function definePipeline(input: Plain): PipelineDefinition
function definePipeline<R, E>(input: Shared<R, E>): PipelineDefinition
function definePipeline<R, E>(input: Plain | Shared<R, E>) {
  return 'layer' in input ? Native.definePipeline(input) : plainPipeline(input)
}

function getJson<A, I>(url: URL, schema: Schema.Codec<A, I>) {
  return request('json.get', { replay: 'safe' }, async (_, fetch) => {
    const response = await fetch(url, { redirect: 'error' })
    if (!response.ok) throw HttpError.withStatus(response, response.status)
    return Schema.decodeUnknownSync(schema)(await response.json())
  })
}

function forEachPage<P extends { items: readonly unknown[]; next?: string | null }, E, R, F, S>(
  fetchPage: (cursor: string | undefined) => Effect.Effect<P, E, R>,
  consume: (page: P) => Effect.Effect<void, F, S>,
) {
  return Effect.gen(function* () {
    const seen = new Set<string>()
    let cursor: string | undefined
    while (true) {
      const page = yield* fetchPage(cursor)
      const next = page.next
      if (next != null && seen.has(next)) return yield* Effect.fail(new RepeatedCursor())
      yield* consume(page)
      if (next == null) return
      seen.add(next)
      cursor = next
    }
  })
}
