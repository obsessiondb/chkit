import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Schema } from 'effect'

import { circlebackTags, Circleback, nonBlankString, toCirclebackRows } from '../client.js'
import { circlebackConfig } from '../config.js'

const meeting = Schema.Struct({ id: nonBlankString, tags: circlebackTags })

export const circleback_meetingsRaw = rawTable({ database: circlebackConfig.database, name: 'circleback_meetings_raw' })

export function readMeetings({ emit }: EffectReadContext<RawRow>) {
  return Circleback.use((client) =>
    Sync.forEachPage(
      client.pages('/meetings', meeting, { ownership: client.settings.ownership }),
      ({ items }) => emit(toCirclebackRows(items, (item) => item.id, client.settings.sourceId)),
    )
  )
}
