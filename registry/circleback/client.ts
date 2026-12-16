import type { RawRow } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Context, Data, Effect, Layer, Schema } from 'effect'
import { HttpClient } from 'effect/http'
import type { z } from 'zod'

import { circlebackReaderConfigSchema, type CirclebackReaderConfig } from './config.js'

type Collection = '/meetings' | '/action-items' | '/people' | '/companies'
export const circlebackId = Schema.Int.check(Schema.isGreaterThan(0))
export const nonBlankString = Schema.String.check(Schema.isPattern(/\S/))
export const circlebackTags = Schema.optionalKey(Schema.Array(Schema.Struct({ name: nonBlankString })))
const baseUrl = 'https://circleback.ai/api'
const segments = Schema.Array(Schema.Struct({ speaker: Schema.NullOr(Schema.String), text: Schema.String, timestamp: Schema.Finite }))

class CirclebackError extends Data.TaggedError('CirclebackError')<{ status: number; resetMs: number }> {}
export class Circleback extends Context.Service<Circleback, ReturnType<typeof createClient>>()('circleback/Client') {}

export function circlebackLayer(config: CirclebackReaderConfig) {
  return Layer.effect(Circleback, Effect.gen(function* () {
    const parsed = circlebackReaderConfigSchema.safeParse(config)
    if (!parsed.success) return yield* Effect.fail(parsed.error)
    return createClient(parsed.data)
  }))
}

function createClient({ apiKey, ...settings }: z.output<typeof circlebackReaderConfigSchema>) {
  const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }

  function get(operation: string, url: string) {
    return Sync.requestEffect(operation, {
      replay: 'safe', status: 'manual',
      classify: (error, facts) => error instanceof CirclebackError && error.status === 429 && Number.isFinite(error.resetMs) && error.resetMs >= 0
        ? { kind: 'rate_limited', retryAfterMs: facts.retryAfterMs ?? error.resetMs }
        : facts.classification,
    }, Effect.gen(function* () {
      const response = yield* HttpClient.get(url, { headers })
      if (response.status >= 400) {
        const reset = response.headers['ratelimit-reset']?.trim()
        return yield* new CirclebackError({ status: response.status, resetMs: reset ? Number(reset) * 1000 : NaN })
      }
      const body: unknown = yield* response.json
      return { body, link: response.headers.link }
    }))
  }

  function pages<S extends Schema.Constraint>(path: Collection, item: S, query: Record<string, string> = {}) {
    const initial = new URL(baseUrl + path)
    for (const [key, value] of Object.entries(query)) initial.searchParams.set(key, value)
    const valid = Schema.is(Schema.Array(item))
    return (url = initial.toString()) => Effect.gen(function* () {
      const { body, link } = yield* get(`circleback.${path.slice(1)}`, url)
      if (!valid(body)) return yield* Effect.fail(new Error('Invalid Circleback collection, expected an array of resource objects.'))
      const next = yield* Effect.try({ try: () => nextLink(link, url, query), catch: () => new Error('Invalid Circleback pagination link.') })
      if (next === initial.toString()) return yield* Effect.fail(new Error('Circleback repeated its initial page.'))
      return { items: body, next }
    })
  }

  function detail<S extends Schema.Constraint>(path: string, schema: S) {
    return Effect.gen(function* () {
      const { body } = yield* get('circleback.detail', baseUrl + path)
      if (!Schema.is(schema)(body)) return yield* Effect.fail(new Error('Invalid Circleback detail response.'))
      return body
    })
  }

  function transcript(meetingId: string) {
    return detail(`/meeting/${encodeURIComponent(meetingId)}/transcript`, segments).pipe(
      Effect.map((data) => ({ status: 'available' as const, data })),
      Effect.catchIf(
        (error): error is CirclebackError & { status: 403 | 404 } => error instanceof CirclebackError &&
          (error.status === 403 || error.status === 404),
        ({ status }) => Effect.succeed({ status: status === 403 ? 'forbidden' : 'not_found', data: null }),
      ),
    )
  }

  return { settings, pages, detail, transcript }
}

interface Tagged { readonly tags?: readonly { name: string }[] }

export function projectTags<T extends Tagged>(item: T) {
  return item.tags ? { ...item, tags: item.tags.map((tag) => tag.name) } : item
}

export function toCirclebackRows<T extends Tagged>(items: readonly T[], id: (item: T) => string | number, sourceId: string): RawRow[] {
  return items.map((item) => ({
    id: JSON.stringify([sourceId, id(item)]),
    raw: { source_id: sourceId, data: projectTags(item) },
  }))
}

function nextLink(header: string | undefined, current: string, query: Record<string, string>): string | undefined {
  if (!header?.trim()) return undefined
  const candidates: string[] = []
  for (const part of header.split(/,(?=\s*<)/)) {
    const link = /^\s*<([^>]+)>\s*(.*)$/.exec(part)
    if (!link) throw new Error('Circleback returned a malformed Link header.')
    const relation = /;\s*rel\s*=\s*(?:"([^"]+)"|([^;\s]+))/.exec(link[2] ?? '')
    if (!(relation?.[1] ?? relation?.[2])?.split(/\s+/).includes('next')) continue
    if (!link[1]) throw new Error('Circleback next page URL is missing.')
    candidates.push(link[1])
  }
  if (candidates.length > 1) throw new Error('Circleback returned multiple next pages.')
  const value = candidates[0]
  if (!value) return undefined
  if (!URL.canParse(value, current)) throw new Error('Circleback returned an invalid next page URL.')
  const next = new URL(value, current)
  if (next.origin !== 'https://circleback.ai' || next.pathname !== new URL(current).pathname || next.username || next.password || next.hash) {
    throw new Error('Circleback next page changed the collection or origin.')
  }
  for (const [key, value] of Object.entries(query)) {
    const values = next.searchParams.getAll(key)
    if (values.length > 1 || values.some((nextValue) => nextValue !== value)) {
      throw new Error(`Circleback next page changed the ${key} filter.`)
    }
    next.searchParams.set(key, value)
  }
  return next.toString()
}
