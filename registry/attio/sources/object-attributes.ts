import { rawTable } from '@chkit/plugin-sync'
import { Effect } from 'effect'

import { Attio } from '../client.js'
import { attioConfig } from '../config.js'
import { readParentRows, type AttioContext } from './common.js'

export const attioObjectAttributesRaw = rawTable({ database: attioConfig.database, name: `${attioConfig.tablePrefix}_object_attributes_raw` })

export function readObjectAttributes(context: AttioContext, object: string) {
  return Effect.gen(function* () {
    const client = yield* Attio
    yield* readParentRows(context, {
      resource: 'object_attributes', parent: { kind: 'objects', ref: object },
      request: (parent) => ({
        path: `/objects/${encodeURIComponent(parent.id)}/attributes`,
        idFields: ['workspace_id', 'object_id', 'attribute_id'],
        query: { show_archived: 'true' },
        pageSize: client.settings.pageSize,
      }),
    })
  })
}
