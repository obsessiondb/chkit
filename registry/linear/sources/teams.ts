import { rawTable } from '@chkit/core'
import type { ReadContext, TimestampRange, TimestampWindowState } from '@chkit/plugin-sync'

import type { ConnectionRequest } from '../client.js'
import type { LinearConfig } from '../config.js'
import { readConnection, windowedConnection } from './common.js'

const query = `query Teams($after: String, $from: DateTimeOrDuration!, $to: DateTimeOrDuration!) {
  teams(first: 100, after: $after, includeArchived: true, orderBy: updatedAt,
    filter: { updatedAt: { gte: $from, lte: $to } }) {
    nodes { id name key description icon color timezone visibility retiredAt
      cyclesEnabled cycleStartDay cycleDuration cycleCooldownTime createdAt updatedAt archivedAt
      parent { id } organization { id }
    }
    pageInfo { hasNextPage endCursor }
  }
}`

export const linear_teamsRaw = rawTable({ database: 'default', name: 'linear_teams_raw' })

export const teamsConnection: ConnectionRequest = { query, path: ['teams'], label: 'teams' }

export function readTeams(context: ReadContext<TimestampRange, TimestampWindowState>, config: LinearConfig) {
  return readConnection(context, config, windowedConnection(teamsConnection, context.selection))
}
