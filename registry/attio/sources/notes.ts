import { rawTable } from '@chkit/plugin-sync'

import { Attio } from '../client.js'
import { attioConfig } from '../config.js'
import { readRows, type AttioContext } from './common.js'

export const attioNotesRaw = rawTable({ database: attioConfig.database, name: `${attioConfig.tablePrefix}_notes_raw` })

export function readNotes(context: AttioContext) {
  return Attio.use((client) =>
    readRows(context, {
      resource: 'notes', request: {
        path: '/notes', idFields: ['workspace_id', 'note_id'], pageSize: client.settings.notesPageSize,
      },
    })
  )
}
