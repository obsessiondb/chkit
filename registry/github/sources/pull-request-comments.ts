import { rawTable, type RawRow, type TimestampRange, type TimestampWindowState } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { GitHub, githubRecord, toGitHubRows, updatedItems } from '../client.js'

export const github_pullRequestCommentsRaw = rawTable({ database: 'default', name: 'github_pull_request_comments_raw' })

export function readPullRequestComments(context: EffectReadContext<RawRow, TimestampRange, TimestampWindowState>, repo: string) {
  return Effect.gen(function* () {
    const client = yield* GitHub
    // This reader owns its discovery and window; the PR metadata stream need not have run.
    yield* Sync.forEachPage(client.pulls(repo), (pulls) => Effect.gen(function* () {
      for (const { number } of pulls.items) {
        yield* Sync.forEachPage(client.pages(`/repos/${repo}/issues/${number}/comments`, githubRecord, { params: { since: context.selection.from.toISOString() } }), (page) => Effect.gen(function* () {
          yield* context.emit(toGitHubRows(yield* updatedItems(page.items, context.selection), repo, (comment) => comment.id, { pull_number: number }))
        }))
      }
    }))
  })
}
