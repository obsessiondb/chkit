import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

import { circlebackId, circlebackTags, Circleback, nonBlankString, toCirclebackRows } from '../client.js'
import { circlebackConfig } from '../config.js'

// The official OpenAPI and Circleback CLI enumerate exactly these native completion statuses.
const statuses = ['PENDING', 'DONE']
const actionItem = Schema.Struct({ id: circlebackId, status: Schema.String, meetingIds: Schema.Array(nonBlankString), tags: circlebackTags })

export const circleback_actionItemsRaw = rawTable({ database: circlebackConfig.database, name: 'circleback_action_items_raw' })

export function readActionItems(context: EffectReadContext<RawRow, undefined, undefined>) {
  return Effect.gen(function* () {
    const client = yield* Circleback
    for (const status of statuses) {
      yield* Sync.forEachPage(client.pages('/action-items', actionItem, { assigneeType: 'Anyone', status }), (page) => Effect.gen(function* () {
        if (page.items.some((item) => item.status !== status)) return yield* Effect.fail(new Error(`Circleback returned an action item outside the ${status} status partition.`))
        yield* context.emit(toCirclebackRows(page.items, (item) => item.id, client.settings.sourceId))
      }))
    }
  })
}
