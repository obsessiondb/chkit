import { Sync } from '@chkit/plugin-sync/effect'
import { Context, Effect, Layer, Schema } from 'effect'
import { HttpBody, HttpClientRequest as Request } from 'effect/http'
import type { z } from 'zod'

import { attioReaderConfigSchema, type AttioReaderConfig } from './config.js'

export interface AttioParent {
  workspaceId: string
  id: string
  slug: string
}

export interface CollectionRequest {
  path: string
  idFields: readonly string[]
  method?: 'GET' | 'POST'
  body?: Record<string, unknown>
  query?: Record<string, string>
  /** Omit for the unpaginated objects, lists, and workspace_members endpoints. */
  pageSize?: number
  valuesField?: 'values' | 'entry_values'
  parent?: { field: 'object_id' | 'list_id'; id: string; workspaceId: string }
}

const ids = Schema.Record(Schema.String, Schema.String)
const attributes = Schema.Record(Schema.String, Schema.Array(Schema.Unknown))
const parentSchema = Schema.Struct({
  data: Schema.Struct({ id: ids, api_slug: Schema.NonEmptyString }),
  error: Schema.optionalKey(Schema.Never),
})

export class Attio extends Context.Service<Attio, ReturnType<typeof createClient>>()('attio/Client') {}

export function attioLayer(config: AttioReaderConfig) {
  return Layer.effect(Attio, Effect.gen(function* () {
    const parsed = attioReaderConfigSchema.safeParse(config)
    if (!parsed.success) return yield* Effect.fail(parsed.error)
    return createClient(parsed.data)
  }))
}

function createClient({ apiToken, ...settings }: z.output<typeof attioReaderConfigSchema>) {
  const base = 'https://api.attio.com/v2'
  const headers = { Authorization: `Bearer ${apiToken}`, Accept: 'application/json', 'Content-Type': 'application/json' }

  function parent(kind: 'objects' | 'lists', ref: string) {
    return Effect.gen(function* () {
      const { data } = yield* Sync.json(`attio.${kind}.get`, { replay: 'safe', schema: parentSchema },
        Request.get(`${base}/${kind}/${encodeURIComponent(ref)}`, { headers }))
      const workspaceId = data.id.workspace_id
      const id = data.id[kind === 'objects' ? 'object_id' : 'list_id']
      if (!workspaceId || !id || (ref !== id && ref !== data.api_slug)) {
        return yield* Effect.fail(new Error('Attio returned a missing or different configured parent.'))
      }
      return { workspaceId, id, slug: data.api_slug }
    })
  }

  function collection(resource: string, request: CollectionRequest) {
    const { pageSize, path, parent, idFields, valuesField } = request
    const entity = Schema.Struct({
      id: ids.check(Schema.makeFilter((id) => idFields.every((key) => !!id[key]))),
      ...(valuesField ? { [valuesField]: attributes } : {}),
    })
    const items = Schema.Array(entity)
    const schema = Schema.Struct({
      data: pageSize === undefined ? items : items.check(Schema.isMaxLength(pageSize)),
      error: Schema.optionalKey(Schema.Never),
    })
    return (cursor?: string) => Effect.gen(function* () {
      const offset = Number(cursor ?? 0)
      const pagination = pageSize === undefined ? {} : { limit: pageSize, offset }
      const url = base + path
      const input = request.method === 'POST'
        ? Request.post(url, { headers, urlParams: request.query, body: yield* HttpBody.json({ ...request.body, ...pagination }) })
        : Request.get(url, { headers, urlParams: { ...request.query, ...pagination } })
      const { data } = yield* Sync.json(`attio.${resource}.list`, { replay: 'safe', schema }, input)
      if (parent && data.some(({ id }) => id.workspace_id !== parent.workspaceId || id[parent.field] !== parent.id)) {
        return yield* Effect.fail(new Error('Attio returned an entity from a different workspace or parent.'))
      }
      const next = data.length === pageSize ? offset + data.length : undefined
      if (next !== undefined && !Number.isSafeInteger(next)) return yield* Effect.fail(new Error('Attio pagination offset exceeded the safe integer range.'))
      return { items: data, next: next?.toString() }
    })
  }
  return { settings, parent, collection }
}
