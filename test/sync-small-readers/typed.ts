import { rawRows } from '@chkit/plugin-sync'
import { listIssues } from './client.js'
import { issues } from './issues.js'
import { Sync } from './test/proposed.js'

const stream = Sync.defineStream({
  ...issues,
  read: ({ selection, emit }) => Sync.forEachPage(
    (cursor) => listIssues(selection, cursor),
    ({ items }) => emit(rawRows(items, (item) => item.id)),
  ),
})

export const typed = Sync.definePipeline({ id: 'demo', streams: [stream] })
