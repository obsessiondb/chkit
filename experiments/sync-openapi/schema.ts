import { Effect } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import * as Api from './generated/schema.js'
import { base, checked } from './provider.js'
import { Sync } from '@chkit/plugin-sync/effect'

const client = Effect.map(HttpClient.HttpClient, http =>
  Api.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(base))))

export const list = (cursor?: string) =>
  Sync.requestEffect('issues.list', { replay: 'safe', status: 'manual' },
    checked(Effect.flatMap(client, api => api.listIssues({ params: { cursor } }))))

export const query = (object: string, limit: number) =>
  Sync.requestEffect('records.query', { replay: 'safe', status: 'manual' },
    checked(Effect.flatMap(client, api => api.queryRecords(object, { payload: { limit } }))))

export const charge = (amount: number) =>
  Sync.requestEffect('billing.charge', { replay: 'never', status: 'manual' },
    checked(Effect.flatMap(client, api => api.charge({ payload: { amount } }))))
