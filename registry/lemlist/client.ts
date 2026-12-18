import type { TimestampRange } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Context, Effect, Layer, Schema } from 'effect'
import { HttpClientRequest as Request } from 'effect/http'
import type { z } from 'zod'

import { lemlistReaderConfigSchema, type LemlistReaderConfig } from './config.js'

type ListResource = 'activities' | 'campaigns' | 'contacts' | 'companies'
type InboxScope = { userId: string } | { contactId: string }
type Consume<E, R> = (items: readonly (typeof item.Type)[]) => Effect.Effect<void, E, R>

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const positive = Schema.Int.check(Schema.isGreaterThan(0))
const id = Schema.String.check(Schema.isPattern(/\S/))
const item = Schema.Struct({ _id: id })
const collection = Schema.Array(item).check(Schema.makeFilter((rows) => new Set(rows.map((row) => row._id)).size === rows.length))
const error = Schema.optionalKey(Schema.Never)
const campaigns = Schema.Union([collection, Schema.Struct({ campaigns: collection, error })])
const offsetListing = Schema.Struct({ data: collection, limit: positive, total: count, offset: count, error })
const inboxListing = Schema.Struct({
  data: collection, error,
  pagination: Schema.Struct({ totalItems: count, perPage: positive, currentPage: positive, totalPages: count, nextPage: Schema.NullOr(Schema.Int) }),
})
const team = Schema.Struct({
  userIds: Schema.optionalKey(Schema.Array(id)),
  users: Schema.optionalKey(Schema.Array(Schema.Struct({ userId: id }))),
  error,
})

export class Lemlist extends Context.Service<Lemlist, ReturnType<typeof createClient>>()('lemlist/Client') {}

export function lemlistLayer(config: LemlistReaderConfig) {
  return Layer.effect(Lemlist, Effect.gen(function* () {
    const parsed = lemlistReaderConfigSchema.safeParse(config)
    if (!parsed.success) return yield* Effect.fail(parsed.error)
    return createClient(parsed.data)
  }))
}

function createClient({ apiKey, ...settings }: z.output<typeof lemlistReaderConfigSchema>) {
  const { pageSize } = settings
  const headers = { Authorization: `Basic ${Buffer.from(`:${apiKey}`).toString('base64')}` }
  const get = (path: string, urlParams: Record<string, string | number>) =>
    Request.get(`https://api.lemlist.com/api${path}`, { headers, urlParams })

  function list<E, R>(resource: ListResource, consume: Consume<E, R>, window?: TimestampRange) {
    return Effect.gen(function* () {
      const seen = new Set<string>()
      let offset = 0
      while (true) {
        const params: Record<string, string | number> = { limit: pageSize, offset }
        if (resource === 'activities' || resource === 'campaigns') params.version = 'v2'
        if (window) {
          params.minDate = window.from.toISOString()
          params.maxDate = window.to.toISOString()
        } else if (resource !== 'contacts') {
          params.sortBy = 'createdAt'
          params.sortOrder = 'asc'
        }
        const request = get(`/${resource}`, params)
        const operation = `lemlist.${resource}.list`
        let items: typeof collection.Type
        let next: number | undefined
        if (resource === 'contacts' || resource === 'companies') {
          const listing = yield* Sync.json(operation, { replay: 'safe', schema: offsetListing }, request)
          items = listing.data
          if (listing.offset !== offset || listing.limit > pageSize || items.length > listing.limit ||
            offset + items.length > listing.total || (items.length < listing.limit && offset + items.length < listing.total)) {
            return yield* Effect.fail(new Error(`Lemlist ${resource} has inconsistent pagination; replay this stream.`))
          }
          next = offset + items.length < listing.total ? offset + listing.limit : undefined
        } else {
          const result = yield* Sync.json(operation, { replay: 'safe', schema: resource === 'campaigns' ? campaigns : collection }, request)
          items = 'campaigns' in result ? result.campaigns : result
          if (items.length > pageSize) return yield* Effect.fail(new Error(`Lemlist ${resource} exceeds pageSize.`))
          next = items.length === pageSize ? offset + items.length : undefined
        }
        if (items.some((row) => seen.has(row._id))) return yield* Effect.fail(new Error(`Lemlist ${resource} repeated a page or object ID; replay this stream.`))
        for (const row of items) seen.add(row._id)
        if (next !== undefined && !Number.isSafeInteger(next)) return yield* Effect.fail(new Error('Lemlist offset exceeded the safe integer range.'))
        yield* consume(items)
        if (next === undefined) return
        offset = next
      }
    })
  }

  function inbox<E, R>(scope: InboxScope, consume: Consume<E, R>) {
    return Effect.gen(function* () {
      const seen = new Set<string>()
      let expectedTotal: number | undefined
      let page = 1
      let skip = 0
      while (true) {
        const request = 'userId' in scope
          ? get('/inbox', { limit: pageSize, userId: scope.userId, page })
          : get(`/inbox/${encodeURIComponent(scope.contactId)}`, { limit: pageSize, skip, markAsRead: 'false' })
        const { data: items, pagination } = yield* Sync.json('lemlist.inbox', { replay: 'safe', schema: inboxListing }, request)
        const { totalItems: total, perPage, currentPage, totalPages, nextPage } = pagination
        if (currentPage !== page || perPage > pageSize || items.length > perPage ||
          (expectedTotal !== undefined && total !== expectedTotal) ||
          (nextPage !== null && (nextPage !== currentPage + 1 || items.length === 0 || currentPage >= totalPages)) ||
          (nextPage === null && totalPages > currentPage)) {
          return yield* Effect.fail(new Error('Lemlist inbox has malformed or incomplete pagination; replay this stream.'))
        }
        if (items.some((row) => seen.has(row._id))) return yield* Effect.fail(new Error('Lemlist inbox repeated a page or object ID; replay this stream.'))
        for (const row of items) seen.add(row._id)
        if (seen.size > total || (nextPage === null && seen.size !== total)) return yield* Effect.fail(new Error('Lemlist inbox ended before its advertised complete collection.'))
        yield* consume(items)
        if (nextPage === null) return
        expectedTotal = total
        page = nextPage
        skip += perPage
      }
    })
  }

  return {
    settings, list, inbox,
    contacts: (ids: readonly string[]) => Effect.gen(function* () {
      const items = yield* Sync.json('lemlist.contacts.get', { replay: 'safe', schema: collection }, get('/contacts', { idsOrEmails: ids.join(',') }))
      const expected = new Set(ids)
      if (items.length !== ids.length || items.some((row) => !expected.has(row._id))) {
        return yield* Effect.fail(new Error('Lemlist contact lookup did not return every discovered contact; replay this stream.'))
      }
      return items
    }),
    // The normal lead list caps results at 500. Export all states instead.
    campaignLeads: (campaignId: string) => Sync.json('lemlist.leads.export', { replay: 'safe', schema: collection },
      get(`/v2/campaigns/${encodeURIComponent(campaignId)}/export/leads`, { state: 'all', format: 'json' })),
    teamUserIds: () => Effect.gen(function* () {
      const members = yield* Sync.json('lemlist.team', { replay: 'safe', schema: team }, get('/team', { version: 'v2' }))
      const ids = members.userIds ?? members.users?.map((user) => user.userId)
      if (!ids?.length) return yield* Effect.fail(new Error('Lemlist team has no member IDs; configure inboxUserIds or restore team access.'))
      return [...new Set(ids)]
    }),
  }
}
