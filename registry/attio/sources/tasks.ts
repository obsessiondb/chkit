import { rawTable } from '@chkit/plugin-sync'
import { Effect } from 'effect'

import { Attio } from '../client.js'
import { attioConfig } from '../config.js'
import { readRows, type AttioContext } from './common.js'

export const attioTasksRaw = rawTable({ database: attioConfig.database, name: `${attioConfig.tablePrefix}_tasks_raw` })

export function readTasks(context: AttioContext) {
  return Effect.gen(function* () {
    const client = yield* Attio
    yield* readRows(context, {
      resource: 'tasks', request: {
        path: '/tasks', idFields: ['workspace_id', 'task_id'], pageSize: client.settings.pageSize,
        query: { sort: 'created_at:asc' },
      },
    })
  })
}
