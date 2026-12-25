import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'

import { Lemlist } from '../client.js'
import { lemlistConfig } from '../config.js'

export const lemlist_companiesRaw = rawTable({ database: lemlistConfig.database, name: 'lemlist_companies_raw' })

export function readCompanies({ emit }: EffectReadContext<RawRow>) {
  return Lemlist.use((client) => {
    const { sourceId } = client.settings
    return client.list('companies', (page) => {
      const rows = page.map((data) => ({ source_id: sourceId, data }))
      return emit(rawRows(rows, ({ data }) => JSON.stringify([sourceId, data._id])))
    })
  })
}
