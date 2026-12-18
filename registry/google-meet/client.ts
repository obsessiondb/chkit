import { Sync } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'
import { HttpClient } from 'effect/http'

import { googleMeetReaderConfigSchema, type GoogleMeetReaderConfig } from './config.js'

export interface CollectionCursor { pageToken?: string; recoveryCount?: number }
interface CollectionOptions { filter?: string; initial?: CollectionCursor; pageSize?: number }
const resource = Schema.Struct({ name: Schema.NonEmptyString })
export type Named = typeof resource.Type
interface Page { items: readonly Named[]; next?: CollectionCursor }

export function createGoogleMeetClient(config: GoogleMeetReaderConfig) {
  return Effect.gen(function* () {
    const parsed = googleMeetReaderConfigSchema.safeParse(config)
    if (!parsed.success) return yield* Effect.fail(parsed.error)
    const { accessToken, ...settings } = parsed.data

    function collection<E, R>(path: string, field: string, consume: (page: Page) => Effect.Effect<void, E, R>, options: CollectionOptions = {}) {
      return Effect.gen(function* () {
        const pageSize = options.pageSize ?? 100
        const itemsSchema = Schema.Array(resource).check(Schema.isMaxLength(pageSize))
        const schema = Schema.Struct({
          nextPageToken: Schema.optionalKey(Schema.NonEmptyString),
          error: Schema.optionalKey(Schema.Never),
        })
        let cursor = options.initial ?? {}
        const seen = new Set([cursor.pageToken])
        while (true) {
          const { pageToken } = cursor
          const page = yield* Sync.requestEffect(`meet.${field.toLowerCase()}`, { replay: 'safe', status: 'manual' }, Effect.gen(function* () {
            const response = yield* HttpClient.get(`https://meet.googleapis.com/v2/${path}`, {
              headers: { Authorization: `Bearer ${accessToken}` },
              urlParams: { pageSize, filter: options.filter, pageToken },
            })
            if (pageToken && (response.status === 400 || response.status === 410)) {
              const body = yield* response.text
              if (/page[_\s-]*token/i.test(body) && /invalid|expir/i.test(body)) return undefined
            }
            if (response.status >= 400) return yield* Effect.fail(new Error('Meet request failed.'))
            return yield* response.json
          }))
          if (page === undefined) {
            if (cursor.recoveryCount) return yield* Effect.fail(new Error(`Meet ${field} repeatedly rejected its page token. Increase the execution budget or migrate the checkpoint after reviewing coverage.`))
            cursor = { recoveryCount: 1 }
            seen.clear()
            yield* consume({ items: [], next: cursor })
            continue
          }
          if (!Schema.is(Schema.Record(Schema.String, Schema.Unknown))(page) || !Schema.is(schema)(page)) return yield* Effect.fail(new Error(`Invalid Meet ${field} page.`))
          const items = page[field] === undefined ? [] : page[field]
          if (!Schema.is(itemsSchema)(items)) return yield* Effect.fail(new Error(`Invalid Meet ${field} page.`))
          for (const item of items) {
            const child = item.name.slice(path.length + 1)
            const inside = field === 'conferenceRecords'
              ? /^conferenceRecords\/[^/?#]+$/.test(item.name)
              : item.name.startsWith(`${path}/`) && !child.includes('/') && !/[?#]/.test(child)
            if (!inside) return yield* Effect.fail(new Error(`Meet ${field} returned a resource outside its requested parent.`))
          }
          const next = page.nextPageToken
          if (!next) return yield* consume({ items })
          if (seen.has(next)) return yield* Effect.fail(new Error('Meet returned a repeated page token.'))
          seen.add(next)
          cursor = { ...cursor, pageToken: next }
          yield* consume({ items, next: cursor })
        }
      })
    }
    return { settings, collection }
  })
}

export type GoogleMeetClient = Effect.Success<ReturnType<typeof createGoogleMeetClient>>
