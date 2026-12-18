import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { Lemlist } from '../client.js'
import { lemlistConfig } from '../config.js'

export const lemlist_inboxMessagesRaw = rawTable({ database: lemlistConfig.database, name: 'lemlist_inbox_messages_raw' })

export function readInboxMessages(context: EffectReadContext<RawRow, undefined, undefined>) {
  return Effect.gen(function* () {
    const client = yield* Lemlist
    const { sourceId } = client.settings
    // Discover all current contacts independently; recent parent/activity watermarks cannot cover late replies.
    yield* client.list('contacts', (contacts) => Effect.gen(function* () {
      for (const contact of contacts) {
        yield* client.inbox({ contactId: contact._id }, (page) =>
          context.emit(rawRows(page.map((data) => ({ source_id: sourceId, contact_id: contact._id, data })), ({ data }) => JSON.stringify([sourceId, contact._id, data._id]))))
      }
    }))
  })
}
