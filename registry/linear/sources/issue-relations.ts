import { rawTable } from '@chkit/core'
import type { ConnectionRequest } from '../client.js'

const query = `query IssueRelations($after: String) {
  issueRelations(first: 100, after: $after, includeArchived: true, orderBy: updatedAt) {
    nodes { id type createdAt updatedAt archivedAt issue { id } relatedIssue { id } }
    pageInfo { hasNextPage endCursor }
  }
}`

export const linear_issueRelationsRaw = rawTable({ database: 'default', name: 'linear_issue_relations_raw' })

export const issueRelationsConnection: ConnectionRequest = { query, path: ['issueRelations'], label: 'issue relations' }
