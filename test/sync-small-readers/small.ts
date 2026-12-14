import { rawRows } from '@chkit/plugin-sync'
import { IssuePage, issues, issueUrl } from './issues.js'
import { Sync } from './test/proposed.js'

const stream = Sync.defineStream({
  ...issues,
  read: ({ selection, emit }) => Sync.forEachPage(
    (cursor) => Sync.getJson(issueUrl(selection, cursor), IssuePage),
    ({ items }) => emit(rawRows(items, (item) => item.id)),
  ),
})

export const small = Sync.definePipeline({ id: 'demo', streams: [stream] })
