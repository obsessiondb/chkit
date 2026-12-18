import { rawTable } from '@chkit/plugin-sync'

import { attioConfig } from '../config.js'
import { readRows, type AttioContext } from './common.js'

export const attioMembersRaw = rawTable({ database: attioConfig.database, name: `${attioConfig.tablePrefix}_members_raw` })

export function readMembers(context: AttioContext) {
  return readRows(context, {
    resource: 'members', request: {
      path: '/workspace_members', idFields: ['workspace_id', 'workspace_member_id'],
    },
  })
}
