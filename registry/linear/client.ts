import type { TimestampRange } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Context, Data, Effect, Layer, Schema } from 'effect'
import { HttpBody, HttpClient } from 'effect/http'

import { linearConfigSchema, type LinearConfig } from './config.js'

export interface ConnectionRequest {
  query: string
  path: readonly string[]
  label: string
  variables?: Record<string, unknown>
  window?: TimestampRange
}

const nonBlank = Schema.String.check(Schema.isPattern(/\S/))
const node = Schema.Struct({ id: nonBlank, labels: Schema.optionalKey(Schema.Unknown) })
const connection = Schema.Struct({
  nodes: Schema.Array(node),
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
})
const windowed = Schema.Struct({ updatedAt: Schema.String })
const object = Schema.Record(Schema.String, Schema.Unknown)
const reply = Schema.Struct({
  data: Schema.optionalKey(Schema.NullOr(object)),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({
    extensions: Schema.optionalKey(Schema.NullOr(Schema.Struct({ code: Schema.Unknown }))),
  }))),
})

export type LinearNode = typeof node.Type
class RateLimit extends Data.TaggedError('LinearRateLimit')<{ resetMs?: number }> {}

export class Linear extends Context.Service<Linear, ReturnType<typeof createClient>>()('linear/Client') {}

export function linearLayer(config: LinearConfig) {
  return Layer.effect(Linear, Effect.gen(function* () {
    const parsed = linearConfigSchema.safeParse(config)
    if (!parsed.success) return yield* Effect.fail(parsed.error)
    return createClient(parsed.data.apiKey)
  }))
}

function createClient(apiKey: string) {
  return function pages<E, R>(request: ConnectionRequest, consume: (items: readonly LinearNode[]) => Effect.Effect<void, E, R>, inline?: unknown) {
    return Sync.forEachPage((cursor) => Effect.gen(function* () {
      let value = inline
      if (cursor !== undefined || inline === undefined) {
        const data = yield* query(apiKey, request, cursor)
        value = request.path.reduce<unknown>((parent, key) => Schema.is(object)(parent) ? parent[key] : undefined, data)
      }
      if (!Schema.is(connection)(value)) return yield* Effect.fail(new Error('Invalid Linear connection nodes or pageInfo.'))
      const { nodes, pageInfo } = value
      if (request.window) {
        const { from, to } = request.window
        for (const item of nodes) {
          const time = Schema.is(windowed)(item) ? Date.parse(item.updatedAt) : NaN
          if (!(time >= from.getTime() && time <= to.getTime())) return yield* Effect.fail(new Error('Invalid Linear updatedAt for the requested window.'))
        }
      }
      const next = pageInfo.hasNextPage ? pageInfo.endCursor : undefined
      if (pageInfo.hasNextPage && !next?.trim()) return yield* Effect.fail(new Error('Linear returned no new cursor.'))
      return { items: nodes, next }
    }), ({ items }) => consume(items))
  }
}

function query(apiKey: string, request: ConnectionRequest, after?: string) {
  return Sync.requestEffect(`linear.${request.label.replaceAll(' ', '.').toLowerCase()}`, {
    replay: 'safe', status: 'manual',
    classify: (error, facts) => error instanceof RateLimit
      ? { kind: 'rate_limited', retryAfterMs: facts.retryAfterMs ?? error.resetMs }
      : facts.classification,
  }, Effect.gen(function* () {
    const body = yield* HttpBody.json({ query: request.query, variables: { ...request.variables, after: after ?? null } })
    const response = yield* HttpClient.post('https://api.linear.app/graphql', { body, headers: { Authorization: apiKey } })
    const { status, headers } = response
    if (status === 429) return yield* rateLimit(headers)
    if (status > 400) return yield* Effect.fail(new Error('Linear request failed.'))
    const payload = yield* response.json
    if (!Schema.is(reply)(payload)) return yield* Effect.fail(new Error('Invalid Linear GraphQL response.'))
    if (payload.errors?.some((error) => error.extensions?.code === 'RATELIMITED')) return yield* rateLimit(headers)
    if (status === 400 || payload.errors?.length || !payload.data) return yield* Effect.fail(new Error('Linear GraphQL request failed.'))
    return payload.data
  }))
}

function rateLimit(headers: Readonly<Record<string, string>>) {
  const resets = ['requests', 'endpoint-requests', 'complexity'].flatMap((kind) => {
    if (headers[`x-ratelimit-${kind}-remaining`] !== '0') return []
    const reset = Number(headers[`x-ratelimit-${kind}-reset`])
    return Number.isFinite(reset) && reset > 0 ? [Math.max(0, reset - Date.now())] : []
  })
  return new RateLimit({ resetMs: resets.length ? Math.max(...resets) : undefined })
}
