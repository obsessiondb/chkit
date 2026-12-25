import { rawTable } from '@chkit/core'
import type { ConnectionRequest, LinearNode } from '../client.js'

const parentsQuery = `query IssueHistoryParents($after: String) {
  issues(first: 100, after: $after, includeArchived: true, orderBy: updatedAt) {
    nodes { id } pageInfo { hasNextPage endCursor }
  }
}`
const historyQuery = `query IssueHistory($id: String!, $after: String) {
  issue(id: $id) { history(first: 100, after: $after, includeArchived: true, orderBy: updatedAt) {
    nodes { id createdAt updatedAt archivedAt issue { id } actorId
      fromTitle toTitle updatedDescription fromAssigneeId toAssigneeId
      fromPriority toPriority fromEstimate toEstimate fromDueDate toDueDate
      fromTeamId toTeamId fromParentId toParentId fromStateId toStateId
      fromCycleId toCycleId fromProjectId toProjectId toConvertedProjectId
      addedLabelIds removedLabelIds archived trashed autoClosed autoArchived attachmentId
      fromSlaStartedAt toSlaStartedAt fromSlaBreachesAt toSlaBreachesAt
      fromSlaBreached toSlaBreached fromSlaType toSlaType
    }
    pageInfo { hasNextPage endCursor }
  } }
}`

export const linear_issueHistoryRaw = rawTable({ database: 'default', name: 'linear_issue_history_raw' })
export const issueHistoryParentsConnection: ConnectionRequest = { query: parentsQuery, path: ['issues'], label: 'history parents' }

export function issueHistoryConnection(issue: LinearNode): ConnectionRequest {
  return { query: historyQuery, path: ['issue', 'history'], variables: { id: issue.id }, label: 'issue history' }
}
