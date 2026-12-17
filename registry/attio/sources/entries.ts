import { rawTable } from '@chkit/plugin-sync'

import { attioConfig } from '../config.js'
import { readParentRows, type AttioContext } from './common.js'

export const attioEntriesRaw = rawTable({ database: attioConfig.database, name: `${attioConfig.tablePrefix}_entries_raw` })

export function readEntries(context: AttioContext, list: string) {
  return readParentRows(context, {
    resource: 'entries', parent: { kind: 'lists', ref: list },
    request: (parent) => ({
      path: `/lists/${encodeURIComponent(parent.id)}/entries/query`,
      idFields: ['workspace_id', 'list_id', 'entry_id'],
      method: 'POST',
      valuesField: 'entry_values',
    }),
  })
}
