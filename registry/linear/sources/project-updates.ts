import { rawTable } from '@chkit/core'
import type { ConnectionRequest } from '../client.js'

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
