import { rawTable } from '@chkit/core'
import { Effect, Schema } from 'effect'
import { Linear, type ConnectionRequest, type LinearNode } from '../client.js'

const query = `query Issues($after: String, $from: DateTimeOrDuration!, $to: DateTimeOrDuration!) {
  issues(first: 100, after: $after, includeArchived: true, orderBy: updatedAt,
    filter: { updatedAt: { gte: $from, lte: $to } }) {
    nodes { id identifier number title description url branchName createdAt updatedAt archivedAt
      startedAt completedAt canceledAt dueDate estimate priority sortOrder subIssueSortOrder
      team { id } state { id name type color } assignee { id } creator { id }
      project { id } cycle { id } parent { id }
      labels(first: 20, includeArchived: true) { nodes { id name } pageInfo { hasNextPage endCursor } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`
const labelsQuery = `query IssueLabels($id: String!, $after: String) {
  issue(id: $id) { labels(first: 100, after: $after, includeArchived: true) {
    nodes { id name } pageInfo { hasNextPage endCursor }
  } }
}`

const label = Schema.Struct({ name: Schema.String.check(Schema.isPattern(/\S/)) })

export const linear_issuesRaw = rawTable({ database: 'default', name: 'linear_issues_raw' })
export const issuesConnection: ConnectionRequest = { query, path: ['issues'], label: 'issues' }

export function completeIssue(issue: LinearNode) {
  return Effect.gen(function* () {
    const pages = yield* Linear
    const labels: string[] = []
    if (issue.labels === undefined) return yield* Effect.fail(new Error('Missing Linear issue labels.'))
    const request = { query: labelsQuery, path: ['issue', 'labels'], variables: { id: issue.id }, label: 'issue labels' }
    yield* pages(request, (items) => Effect.gen(function* () {
      for (const item of items) {
        if (!Schema.is(label)(item)) return yield* Effect.fail(new Error('Missing Linear label name.'))
        labels.push(item.name)
      }
    }), issue.labels)
    return { ...issue, labels }
  })
}
