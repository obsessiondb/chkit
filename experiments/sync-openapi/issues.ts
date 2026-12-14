import { rawRows, rawTable } from '@chkit/plugin-sync'
import type { Requests } from '@chkit/plugin-sync/effect'
import { Data, Effect } from 'effect'
import { Sync } from '@chkit/plugin-sync/effect'

export class RepeatedCursor extends Data.TaggedError('RepeatedCursor') {}
export type Page = { items: readonly { id: string }[], next?: string | null }

export function issues<E>(list: (cursor?: string) => Effect.Effect<Page, E, Requests>) {
  return Sync.defineStream({
    id: 'issues', destination: rawTable({ database: 'demo', name: 'issues' }),
    read: ({ emit }) => Effect.gen(function* () {
      const seen = new Set<string>()
      let cursor: string | undefined
      while (true) {
        const { items, next } = yield* list(cursor)
        if (next != null && seen.has(next)) return yield* new RepeatedCursor()
        yield* emit(rawRows(items, item => item.id))
        if (next == null) return
        seen.add(next)
        cursor = next
      }
    }),
  })
}
