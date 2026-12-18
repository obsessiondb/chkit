import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { Lemlist } from '../client.js'
import { lemlistConfig } from '../config.js'

export const lemlist_contactsRaw = rawTable({ database: lemlistConfig.database, name: 'lemlist_contacts_raw' })

export function readContacts(context: EffectReadContext<RawRow, undefined, undefined>) {
  return Effect.gen(function* () {
    const client = yield* Lemlist
    const { sourceId } = client.settings
    yield* client.list('contacts', (page) => Effect.gen(function* () {
      if (page.length === 0) return
      // List items omit custom fields; hydrate complete objects of the same resource in <=100-ID batches.
      const contacts = yield* client.contacts(page.map((item) => item._id))
      yield* context.emit(rawRows(contacts.map((data) => ({ source_id: sourceId, data })), ({ data }) => JSON.stringify([sourceId, data._id])))
    }))
  })
}
