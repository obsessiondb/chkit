import { rawTable } from '@chkit/core'
import type { ConnectionRequest } from '../client.js'

const query = `query Projects($after: String, $from: DateTimeOrDuration!, $to: DateTimeOrDuration!) {
  projects(first: 100, after: $after, includeArchived: true, orderBy: updatedAt,
    filter: { updatedAt: { gte: $from, lte: $to } }) {
    nodes { id name description content url slugId icon color createdAt updatedAt archivedAt
      startDate startDateResolution targetDate targetDateResolution startedAt completedAt canceledAt
      priority sortOrder lead { id } creator { id } status { id name type color }
    }
    pageInfo { hasNextPage endCursor }
  }
}`

export const linear_projectsRaw = rawTable({ database: 'default', name: 'linear_projects_raw' })

export const projectsConnection: ConnectionRequest = { query, path: ['projects'], label: 'projects' }
