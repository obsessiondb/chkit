import { rawRows, rawTable, type RawRow } from '@chkit/plugin-sync'
import type { EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { createSlackClient } from '../client.js'
import { slackConfig, type SlackReaderConfig } from '../config.js'

export const slackChannelsRaw = rawTable({ database: slackConfig.database, name: `${slackConfig.tablePrefix}_channels_raw` })

export function readChannels(context: EffectReadContext<RawRow, undefined, undefined>, config: SlackReaderConfig) {
  return Effect.gen(function* () {
    const client = yield* createSlackClient(config)
    const { sourceId } = client.settings
    const teamId = yield* client.workspace()
    yield* client.conversations((items) =>
      context.emit(rawRows(items.map((data) => ({ source_id: sourceId, team_id: teamId, data })), ({ data }) => JSON.stringify([sourceId, 'channels', teamId, data.id]))))
  })
}
