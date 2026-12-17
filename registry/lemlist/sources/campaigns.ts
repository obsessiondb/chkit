import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'

import { Lemlist } from '../client.js'
import { lemlistConfig } from '../config.js'

export const lemlist_campaignsRaw = rawTable({ database: lemlistConfig.database, name: 'lemlist_campaigns_raw' })

// No reliable modification filter: default fullSync records completion and safely replays failures.
export function readCampaigns({ emit }: EffectReadContext<RawRow>) {
  return Lemlist.use((client) =>
    client.list('campaigns', (page) =>
      emit(rawRows(page, (item) => item._id)))
  )
}
