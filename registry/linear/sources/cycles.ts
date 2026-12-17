import { rawTable } from '@chkit/core'
import type { ConnectionRequest } from '../client.js'

const query = `query Cycles($after: String, $from: DateTimeOrDuration!, $to: DateTimeOrDuration!) {
  cycles(first: 100, after: $after, includeArchived: true, orderBy: updatedAt,
    filter: { updatedAt: { gte: $from, lte: $to } }) {
    nodes { id number name description startsAt endsAt completedAt autoArchivedAt
      createdAt updatedAt archivedAt team { id }
    }
    pageInfo { hasNextPage endCursor }
  }
}`

export const linear_cyclesRaw = rawTable({ database: 'default', name: 'linear_cycles_raw' })

export const cyclesConnection: ConnectionRequest = { query, path: ['cycles'], label: 'cycles' }
