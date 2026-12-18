import { rawTable } from '@chkit/plugin-sync'
import { Effect } from 'effect'

import { Attio } from '../client.js'
import { attioConfig } from '../config.js'
import { readParentRows, type AttioContext } from './common.js'

export const attioEntriesRaw = rawTable({ database: attioConfig.database, name: `${attioConfig.tablePrefix}_entries_raw` })

export function readEntries(context: AttioContext, list: string) {
  return Effect.gen(function* () {
    const client = yield* Attio
    yield* readParentRows(context, {
      resource: 'entries', parent: { kind: 'lists', ref: list },
      request: (parent) => ({
        path: `/lists/${encodeURIComponent(parent.id)}/entries/query`,
        idFields: ['workspace_id', 'list_id', 'entry_id'],
        method: 'POST',
        valuesField: 'entry_values',
        pageSize: client.settings.pageSize,
      }),
    })
  })
}
