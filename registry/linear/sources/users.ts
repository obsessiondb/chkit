import { rawTable } from '@chkit/core'
import type { ConnectionRequest } from '../client.js'

const query = `query Users($after: String, $from: DateTimeOrDuration!, $to: DateTimeOrDuration!) {
  users(first: 100, after: $after, includeArchived: true, includeDisabled: true, orderBy: updatedAt,
    filter: { updatedAt: { gte: $from, lte: $to } }) {
    nodes { id name displayName email description title avatarUrl url timezone
      active admin owner guest app disableReason createdAt updatedAt archivedAt organization { id }
    }
    pageInfo { hasNextPage endCursor }
  }
}`

export const linear_usersRaw = rawTable({ database: 'default', name: 'linear_users_raw' })

export const usersConnection: ConnectionRequest = { query, path: ['users'], label: 'users' }
