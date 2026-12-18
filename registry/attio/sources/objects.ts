import { rawTable } from '@chkit/plugin-sync'

import { attioConfig } from '../config.js'
import { readRows, type AttioContext } from './common.js'

export const attioObjectsRaw = rawTable({ database: attioConfig.database, name: `${attioConfig.tablePrefix}_objects_raw` })

export function readObjects(context: AttioContext) {
  return readRows(context, {
    resource: 'objects', request: { path: '/objects', idFields: ['workspace_id', 'object_id'] },
  })
}
