import { rawTable } from '@chkit/plugin-sync'

import { attioConfig } from '../config.js'
import { readParentRows, type AttioContext } from './common.js'

export const attioListAttributesRaw = rawTable({ database: attioConfig.database, name: `${attioConfig.tablePrefix}_list_attributes_raw` })

export function readListAttributes(context: AttioContext, list: string) {
  return readParentRows(context, {
    resource: 'list_attributes', parent: { kind: 'lists', ref: list },
    request: (parent) => ({
      path: `/lists/${encodeURIComponent(parent.id)}/attributes`,
      idFields: ['workspace_id', 'object_id', 'attribute_id'],
      query: { show_archived: 'true' },
    }),
  })
}
