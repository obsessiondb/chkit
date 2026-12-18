import { Sync } from '@chkit/plugin-sync/effect'

import { slackConfig, type SlackReaderConfig } from './config.js'
import { readChannels, slackChannelsRaw } from './sources/channels.js'
import { readUsers, slackUsersRaw } from './sources/users.js'
import { readMessages, slackMessagesRaw } from './sources/messages.js'
import { slackMessageStrategy } from './state.js'

// One installation pipeline, with independent streams for the three resource types.
// Destination names come from config.ts when the raw schemas load.
export function createSlackPipeline(config: SlackReaderConfig = slackConfig) {
  const boundConfig = { ...config, channels: config.channels ? [...config.channels] : undefined, conversationTypes: [...config.conversationTypes] }
  return Sync.definePipeline({
    id: boundConfig.sourceId,
    tags: ['provider:slack'],
    maxStreams: 1,
    maxFetches: 1,
    maxLoads: 1,
    streams: [
      Sync.defineStream({ batchSize: 500, id: `${boundConfig.sourceId}.channels`, tags: ['resource:channels'], destination: slackChannelsRaw, read: (context) => readChannels(context, boundConfig) }),
      Sync.defineStream({ batchSize: 500, id: `${boundConfig.sourceId}.users`, tags: ['resource:users'], destination: slackUsersRaw, read: (context) => readUsers(context, boundConfig) }),
      Sync.defineStream({ batchSize: 1, id: `${boundConfig.sourceId}.messages`, tags: ['resource:messages'], destination: slackMessagesRaw, incremental: slackMessageStrategy, read: (context) => readMessages(context, boundConfig) }),
    ],
  })
}

export const slack = createSlackPipeline()
