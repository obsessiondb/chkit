import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { Lemlist } from '../client.js'
import { lemlistConfig } from '../config.js'

export const lemlist_campaignLeadsRaw = rawTable({ database: lemlistConfig.database, name: 'lemlist_campaign_leads_raw' })

export function readCampaignLeads(context: EffectReadContext<RawRow, undefined, undefined>) {
  return Effect.gen(function* () {
    const client = yield* Lemlist
    const { sourceId, pageSize } = client.settings
    // Own complete campaign discovery: old campaigns can gain leads without changing their creation date.
    yield* client.list('campaigns', (campaigns) => Effect.gen(function* () {
      for (const campaign of campaigns) {
        const leads = yield* client.campaignLeads(campaign._id)
        for (let offset = 0; offset < leads.length; offset += pageSize) {
          const rows = leads.slice(offset, offset + pageSize).map((data) => ({ source_id: sourceId, campaign_id: campaign._id, data }))
          yield* context.emit(rawRows(rows, ({ data }) => JSON.stringify([sourceId, campaign._id, data._id])))
        }
      }
    }))
  })
}
