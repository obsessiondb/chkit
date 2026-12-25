import { rawTable } from '@chkit/core'
import type { ConnectionRequest } from '../client.js'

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
