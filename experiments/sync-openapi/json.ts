import { rawRows, rawTable } from '@chkit/plugin-sync'
import { type Requests, Sync } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'
import { HttpBody, HttpClient, HttpClientRequest } from 'effect/http'
import * as Api from './generated/types.js'
import { base } from './provider.js'

export const schema = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String })),
  next: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(Schema.Never),
})

const client = Effect.map(HttpClient.HttpClient, http =>
  Api.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(base))))

export const direct = (cursor?: string) =>
  HttpClientRequest.get(`${base}/issues`, { urlParams: { cursor } })

export const generated = (cursor?: string) =>
  Effect.flatMap(client, api => api.listIssues({ params: { cursor } }))

export const list = (cursor?: string) =>
  Sync.json('issues.list', { replay: 'safe', schema }, generated(cursor))

export const listDirect = (cursor?: string) =>
  Sync.json('issues.list', { replay: 'safe', schema }, direct(cursor))

export const query = (object: string, limit: number) =>
  Sync.json('records.query', { replay: 'safe', schema },
    Effect.flatMap(client, api => api.queryRecords(object, { payload: { limit } })))

export const queryDirect = (limit: number) =>
  Sync.json('records.query', { replay: 'safe', schema },
    HttpClientRequest.post(`${base}/objects/a%2Fb%20%CF%80/records/query`, { body: HttpBody.jsonUnsafe({ limit }) }))

export function issues<E>(fetchPage: (cursor?: string) => Effect.Effect<typeof schema.Type, E, Requests>) {
  return Sync.defineStream({
    id: 'issues', destination: rawTable({ database: 'demo', name: 'issues' }),
    read: ({ emit }) => Sync.forEachPage(fetchPage, ({ items }) => emit(rawRows(items, item => item.id))),
  })
}
