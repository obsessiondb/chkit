import { rawTable, type RawRow, type TimestampRange, type TimestampWindowState } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

import { GitHub, githubId, pullNumber, toGitHubRows, updatedItems } from '../client.js'

const reviewComment = Schema.Struct({ id: githubId, pull_request_url: Schema.String })

export const github_pullRequestReviewCommentsRaw = rawTable({ database: 'default', name: 'github_pull_request_review_comments_raw' })

export function readPullRequestReviewComments(context: EffectReadContext<RawRow, TimestampRange, TimestampWindowState>, repo: string) {
  return Effect.gen(function* () {
    const client = yield* GitHub
    yield* Sync.forEachPage(client.pages(`/repos/${repo}/pulls/comments`, reviewComment, { params: {
      since: context.selection.from.toISOString(), sort: 'updated', direction: 'asc',
    } }), (page) => Effect.gen(function* () {
      const comments = yield* updatedItems(page.items, context.selection)
      for (const comment of comments) {
        const number = pullNumber(comment.pull_request_url, repo)
        if (!number) return yield* Effect.fail(new Error('GitHub review comment has an unexpected pull_request_url.'))
        yield* context.emit(toGitHubRows([comment], repo, (item) => item.id, { pull_number: number }))
      }
    }))
  })
}
