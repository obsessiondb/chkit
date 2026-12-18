import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { Lemlist } from '../client.js'
import { lemlistConfig } from '../config.js'

export const lemlist_companiesRaw = rawTable({ database: lemlistConfig.database, name: 'lemlist_companies_raw' })

export function readCompanies(context: EffectReadContext<RawRow, undefined, undefined>) {
  return Effect.gen(function* () {
    const client = yield* Lemlist
    const { sourceId } = client.settings
    yield* client.list('companies', (page) =>
      context.emit(rawRows(page.map((data) => ({ source_id: sourceId, data })), ({ data }) => JSON.stringify([sourceId, data._id]))))
  })
}
