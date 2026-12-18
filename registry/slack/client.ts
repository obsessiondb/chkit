import { Sync } from '@chkit/plugin-sync/effect'
import { Data, Effect, Schema } from 'effect'
import { HttpClient, HttpClientRequest as Request } from 'effect/http'

import { slackReaderConfigSchema, type SlackReaderConfig } from './config.js'

type MessageMethod = 'conversations.history' | 'conversations.replies'
type Method = 'auth.test' | 'conversations.list' | 'users.list' | MessageMethod
type Consume<E, R> = (items: readonly (typeof entity.Type)[]) => Effect.Effect<void, E, R>
const id = Schema.String.check(Schema.isPattern(/\S/))
const timestamp = Schema.String.check(Schema.isPattern(/^\d+\.\d{1,6}$/))
const entity = Schema.Struct({ id })
const message = Schema.Struct({
  ts: timestamp, thread_ts: Schema.optionalKey(timestamp),
  reply_count: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})
export type SlackMessage = typeof message.Type
const workspace = Schema.Struct({ team_id: id })
const envelope = Schema.Struct({
  ok: Schema.Boolean, error: Schema.optionalKey(Schema.String), needed: Schema.optionalKey(Schema.String),
  has_more: Schema.optionalKey(Schema.Boolean),
  response_metadata: Schema.optionalKey(Schema.Struct({ next_cursor: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
  channels: Schema.optionalKey(Schema.Unknown), members: Schema.optionalKey(Schema.Unknown), messages: Schema.optionalKey(Schema.Unknown),
})
const transient = new Set(['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout'])
const errorCodes = new Set(['missing_scope', 'not_in_channel', 'channel_not_found', 'invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'])
const scopes = new Set(['channels:read', 'groups:read', 'im:read', 'mpim:read', 'users:read', 'channels:history', 'groups:history', 'im:history', 'mpim:history'])

class SlackRetry extends Data.TaggedError('SlackRetry')<{ limited: boolean }> {}

export function createSlackClient(config: SlackReaderConfig) {
  return Effect.gen(function* () {
    const parsed = slackReaderConfigSchema.safeParse(config)
    if (!parsed.success) return yield* Effect.fail(parsed.error)
    const { token, ...settings } = parsed.data
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' }

    function call(method: Method, urlParams: Record<string, string | undefined> = {}) {
      const url = `https://slack.com/api/${method}`
      const request = method === 'auth.test' ? Request.post(url, { headers }) : Request.get(url, { headers, urlParams })
      return Effect.gen(function* () {
        const payload = yield* Sync.requestEffect(`slack.${method}`, {
          replay: 'safe',
          classify: (error, facts) => error instanceof SlackRetry
            ? error.limited ? { kind: 'rate_limited', retryAfterMs: facts.retryAfterMs ?? 60_000 } : { kind: 'transient' }
            : facts.classification,
        }, Effect.gen(function* () {
          const response = yield* HttpClient.execute(request)
          const value = yield* response.json
          if (Schema.is(envelope)(value) && !value.ok && value.error) {
            const limited = value.error === 'ratelimited' || value.error === 'rate_limited'
            if (limited || transient.has(value.error)) return yield* new SlackRetry({ limited })
          }
          return value
        }))
        if (!Schema.is(envelope)(payload)) return yield* Effect.fail(new Error('Invalid input from Slack, check ok and response_metadata.next_cursor.'))
        if (payload.ok && !payload.error) return payload
        if (payload.error === 'invalid_cursor') return payload
        const code = payload.error && errorCodes.has(payload.error) ? payload.error : 'request denied'
        const needed = payload.needed?.split(',').filter((scope) => scopes.has(scope)).join(', ')
        const hint = method === 'conversations.replies' ? ' Disable includeReplies explicitly for history-only reads.' : ''
        return yield* Effect.fail(new Error(`Slack ${method} failed (${code}).${needed ? ` Required scopes: ${needed}.` : ''} Check the token, resource scopes, and conversation access.${hint}`))
      })
    }

    function entities<E, R>(method: 'conversations.list' | 'users.list', consume: Consume<E, R>) {
      return Effect.gen(function* () {
        const channels = method === 'conversations.list'
        const selected = channels ? settings.channels : undefined
        const missing = new Set(selected)
        yield* Sync.forEachPage((cursor) => Effect.gen(function* () {
          const payload = yield* call(method, {
            limit: String(settings.pageSize), cursor,
            ...(channels ? { types: settings.conversationTypes.join(','), exclude_archived: 'false' } : {}),
          })
          if (payload.error) return yield* Effect.fail(new Error(`Slack ${method} pagination cursor expired.`))
          const field = channels ? 'channels' : 'members'
          const items = payload[field]
          if (!Schema.is(Schema.Array(entity))(items)) return yield* Effect.fail(new Error(`Invalid input for Slack ${field}, expected an array of objects with IDs.`))
          const next = payload.response_metadata?.next_cursor?.trim() || undefined
          if (payload.has_more && !next) return yield* Effect.fail(new Error(`Slack ${method} reports more data without a pagination cursor.`))
          return { items: selected ? items.filter((item) => selected.includes(item.id)) : items, next }
        }), ({ items }) => {
          for (const item of items) missing.delete(item.id)
          return consume(items)
        })
        for (const channel of missing) return yield* Effect.fail(new Error(`Configured Slack channel "${channel}" was not found or is not accessible for conversationTypes.`))
      })
    }

    // Empty pages and the thread parent alone need a live cursor. A message establishes a time boundary.
    function messages(method: MessageMethod, query: Record<string, string>) {
      return Effect.gen(function* () {
        const messages = new Map<string, SlackMessage>()
        for (let attempt = 0; ; attempt++) {
          let expired = false
          let hasMore = false
          yield* Sync.forEachPage((cursor) => Effect.gen(function* () {
            const payload = yield* call(method, { ...query, cursor, limit: String(settings.messagePageSize) })
            if (payload.error) {
              if (!cursor || attempt > 0) return yield* Effect.fail(new Error(`Slack ${method} pagination cursor expired.`))
              expired = true
              return { items: [], next: undefined }
            }
            const items = payload.messages
            if (!Schema.is(Schema.Array(message))(items)) return yield* Effect.fail(new Error('Invalid Slack messages, expected an unmodified decimal timestamp string for ts and thread_ts.'))
            const next = payload.response_metadata?.next_cursor?.trim()
            hasMore = payload.has_more === true || !!next
            if (!hasMore || items.some((item) => method !== 'conversations.replies' || item.ts !== query.ts)) return { items, next: undefined }
            if (!next) return yield* Effect.fail(new Error('Slack empty page did not provide a new continuation.'))
            return { items, next }
          }), ({ items }) => Effect.sync(() => {
            for (const item of items) messages.set(item.ts, item)
          }))
          if (!expired) return { items: [...messages.values()], hasMore }
        }
      })
    }

    return {
      settings, messages,
      workspace: () => Effect.gen(function* () {
        const payload = yield* call('auth.test')
        if (payload.error || !Schema.is(workspace)(payload)) return yield* Effect.fail(new Error('Invalid Slack workspace.'))
        return payload.team_id
      }),
      conversations: <E, R>(consume: Consume<E, R>) => entities('conversations.list', consume),
      users: <E, R>(consume: Consume<E, R>) => entities('users.list', consume),
    }
  })
}
