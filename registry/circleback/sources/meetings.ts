import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

import { circlebackTags, Circleback, nonBlankString, toCirclebackRows } from '../client.js'
import { circlebackConfig } from '../config.js'

const meeting = Schema.Struct({ id: nonBlankString, tags: circlebackTags })

export const circleback_meetingsRaw = rawTable({ database: circlebackConfig.database, name: 'circleback_meetings_raw' })

export function readMeetings(context: EffectReadContext<RawRow, undefined, undefined>) {
  return Effect.gen(function* () {
    const client = yield* Circleback
    yield* Sync.forEachPage(client.pages('/meetings', meeting, { ownership: client.settings.ownership }), (page) =>
      context.emit(toCirclebackRows(page.items, (item) => item.id, client.settings.sourceId)))
  })
}
