import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

import { circlebackId, circlebackTags, Circleback, toCirclebackRows } from '../client.js'
import { circlebackConfig } from '../config.js'

const person = Schema.Struct({ id: circlebackId, tags: circlebackTags })
const personDetail = Schema.Struct({ ...person.fields, error: Schema.optionalKey(Schema.Never), externalLinks: Schema.Array(Schema.Unknown) })

export const circleback_peopleRaw = rawTable({ database: circlebackConfig.database, name: 'circleback_people_raw' })

export function readPeople(context: EffectReadContext<RawRow, undefined, undefined>) {
  return Effect.gen(function* () {
    const client = yield* Circleback
    yield* Sync.forEachPage(client.pages('/people', person), (page) => Effect.gen(function* () {
      for (const listed of page.items) {
        const detail = yield* client.detail(`/person/${listed.id}`, personDetail)
        if (detail.id !== listed.id) return yield* Effect.fail(new Error('Circleback person detail changed its ID.'))
        yield* context.emit(toCirclebackRows([{ ...listed, ...detail }], (item) => item.id, client.settings.sourceId))
      }
    }))
  })
}
