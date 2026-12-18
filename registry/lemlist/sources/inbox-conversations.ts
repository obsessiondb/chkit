import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { Lemlist } from '../client.js'
import { lemlistConfig } from '../config.js'

export const lemlist_inboxConversationsRaw = rawTable({ database: lemlistConfig.database, name: 'lemlist_inbox_conversations_raw' })

export function readInboxConversations(context: EffectReadContext<RawRow, undefined, undefined>) {
  return Effect.gen(function* () {
    const client = yield* Lemlist
    const { sourceId, inboxUserIds } = client.settings
    const userIds = inboxUserIds?.length ? inboxUserIds : yield* client.teamUserIds()
    for (const userId of userIds) {
      yield* client.inbox({ userId }, (page) =>
        context.emit(rawRows(page.map((data) => ({ source_id: sourceId, user_id: userId, data })), ({ data }) => JSON.stringify([sourceId, userId, data._id]))))
    }
  })
}
