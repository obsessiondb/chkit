import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

import { Circleback, nonBlankString } from '../client.js'
import { circlebackConfig } from '../config.js'

const meeting = Schema.Struct({ id: nonBlankString })

export const circleback_meetingTranscriptsRaw = rawTable({ database: circlebackConfig.database, name: 'circleback_meeting_transcripts_raw' })

/** Discover every eligible meeting here: old meetings can gain transcripts without metadata changes. */
export function readMeetingTranscripts(context: EffectReadContext<RawRow, undefined, undefined>) {
  return Effect.gen(function* () {
    const client = yield* Circleback
    const { ownership, sourceId } = client.settings
    yield* Sync.forEachPage(client.pages('/meetings', meeting, { ownership }), (page) => Effect.gen(function* () {
      for (const { id } of page.items) {
        const snapshot = yield* client.transcript(id)
        const observations: Record<string, unknown>[] = [{ source_id: sourceId, meeting_id: id, kind: 'availability', status: snapshot.status }]
        if (snapshot.status === 'available') observations.unshift({ source_id: sourceId, kind: 'transcript', meeting_id: id, ...snapshot })
        // Unavailability changes read evidence, not the last successful transcript snapshot.
        yield* context.emit(rawRows(observations, (item) => JSON.stringify(item.kind === 'transcript' ? [sourceId, id] : [sourceId, id, 'availability'])))
      }
    }))
  })
}
