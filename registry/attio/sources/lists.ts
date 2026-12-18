import { rawTable } from '@chkit/plugin-sync'

import { attioConfig } from '../config.js'
import { readRows, type AttioContext } from './common.js'

export const attioListsRaw = rawTable({ database: attioConfig.database, name: `${attioConfig.tablePrefix}_lists_raw` })

export function readLists(context: AttioContext) {
  return readRows(context, {
    resource: 'lists', request: { path: '/lists', idFields: ['workspace_id', 'list_id'] },
  })
}
