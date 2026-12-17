import { rawTable } from '@chkit/core'
import type { ReadContext, TimestampRange, TimestampWindowState } from '@chkit/plugin-sync'

import type { ConnectionRequest } from '../client.js'
import type { LinearConfig } from '../config.js'
import { readConnection, windowedConnection } from './common.js'

const query = `query Comments($after: String, $from: DateTimeOrDuration!, $to: DateTimeOrDuration!) {
  comments(first: 100, after: $after, includeArchived: true, orderBy: updatedAt,
    filter: { updatedAt: { gte: $from, lte: $to } }) {
    nodes { id body url createdAt updatedAt archivedAt editedAt resolvedAt quotedText reactionData
      issueId projectUpdateId documentContentId initiativeUpdateId projectId initiativeId
      parentId resolvingCommentId user { id } externalUser { id } resolvingUser { id }
    }
    pageInfo { hasNextPage endCursor }
  }
}`

export const linear_commentsRaw = rawTable({ database: 'default', name: 'linear_comments_raw' })

export const commentsConnection: ConnectionRequest = { query, path: ['comments'], label: 'comments' }

export function readComments(context: ReadContext<TimestampRange, TimestampWindowState>, config: LinearConfig) {
  return readConnection(context, config, windowedConnection(commentsConnection, context.selection))
}
