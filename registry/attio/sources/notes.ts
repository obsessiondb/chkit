import { rawTable } from '@chkit/plugin-sync'
import { Effect } from 'effect'

import { Attio } from '../client.js'
import { attioConfig } from '../config.js'
import { readRows, type AttioContext } from './common.js'

export const attioNotesRaw = rawTable({ database: attioConfig.database, name: `${attioConfig.tablePrefix}_notes_raw` })

export function readNotes(context: AttioContext) {
  return Effect.gen(function* () {
    const client = yield* Attio
    yield* readRows(context, {
      resource: 'notes', request: {
        path: '/notes', idFields: ['workspace_id', 'note_id'], pageSize: client.settings.notesPageSize,
      },
    })
  })
}
