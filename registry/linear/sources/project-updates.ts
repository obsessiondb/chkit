import { rawTable } from '@chkit/core'
import type { ReadContext, TimestampRange, TimestampWindowState } from '@chkit/plugin-sync'

import type { ConnectionRequest } from '../client.js'
import type { LinearConfig } from '../config.js'
import { readConnection, windowedConnection } from './common.js'

const query = `query ProjectUpdates($after: String, $from: DateTimeOrDuration!, $to: DateTimeOrDuration!) {
  projectUpdates(first: 100, after: $after, includeArchived: true, orderBy: updatedAt,
    filter: { updatedAt: { gte: $from, lte: $to } }) {
    nodes { id body url slugId health createdAt updatedAt archivedAt editedAt reactionData
      project { id } user { id }
    }
    pageInfo { hasNextPage endCursor }
  }
}`

export const linear_projectUpdatesRaw = rawTable({ database: 'default', name: 'linear_project_updates_raw' })

export const projectUpdatesConnection: ConnectionRequest = { query, path: ['projectUpdates'], label: 'project updates' }

export function readProjectUpdates(context: ReadContext<TimestampRange, TimestampWindowState>, config: LinearConfig) {
  return readConnection(context, config, windowedConnection(projectUpdatesConnection, context.selection))
}
