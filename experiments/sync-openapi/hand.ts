import { Sync } from '@chkit/plugin-sync/effect'
import { getIssues, post, records } from './wire.js'

export const list = (cursor?: string) =>
  Sync.requestEffect('issues.list', { replay: 'safe' }, getIssues({ cursor }))

export const query = (object: string, limit: number) =>
  Sync.requestEffect('records.query', { replay: 'safe' }, records(object, { limit }))

export const charge = (amount: number) =>
  Sync.requestEffect('billing.charge', { replay: 'never' }, post('/charges', { amount }))
