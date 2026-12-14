import type * as Api from './generated/types.js'
import { Sync } from '@chkit/plugin-sync/effect'
import { getIssues, post, records } from './wire.js'

export const list = (cursor?: string) =>
  Sync.requestEffect('issues.list', { replay: 'safe' }, getIssues({ cursor } satisfies Api.ListIssuesParams))

export const query = (object: Api.QueryRecordsPathParams['object'], limit: number) =>
  Sync.requestEffect('records.query', { replay: 'safe' }, records(object, { limit } satisfies Api.QueryRecordsRequestJson))

export const charge = (amount: number) =>
  Sync.requestEffect('billing.charge', { replay: 'never' }, post('/charges', { amount } satisfies Api.ChargeRequestJson))
