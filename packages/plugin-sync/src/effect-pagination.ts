import { Data, Effect } from 'effect'

export class PaginationError extends Data.TaggedError('PaginationError')<{
  reason: 'invalidPage' | 'repeatedCursor'
}> {
  override get message() {
    return this.reason === 'invalidPage'
      ? 'Expected a page with an items array and an optional string or null next cursor.'
      : 'Provider returned a repeated cursor.'
  }
}

interface CursorPage {
  readonly items: readonly unknown[]
  readonly next?: string | null | undefined
}

/** Consume every page sequentially. Only null or a missing continuation ends the read. */
export function forEachPage<Page extends CursorPage, E, R, E2, R2>(
  fetchPage: (cursor: string | undefined) => Effect.Effect<Page, E, R>,
  consume: (page: Page) => Effect.Effect<void, E2, R2>,
): Effect.Effect<void, E | E2 | PaginationError, R | R2> {
  return Effect.gen(function* () {
    const seen = new Set<string>()
    let cursor: string | undefined
    while (true) {
      const page = yield* fetchPage(cursor)
      const next = page?.next
      if (!Array.isArray(page?.items) || (next != null && typeof next !== 'string')) {
        return yield* new PaginationError({ reason: 'invalidPage' })
      }
      if (next != null && seen.has(next)) return yield* new PaginationError({ reason: 'repeatedCursor' })
      yield* consume(page)
      if (next == null) return
      seen.add(next)
      cursor = next
    }
  })
}
