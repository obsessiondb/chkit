import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { GitHub, githubRecord, toGitHubRows } from '../client.js'

export const github_pullRequestReviewsRaw = rawTable({ database: 'default', name: 'github_pull_request_reviews_raw' })

export function readPullRequestReviews(context: EffectReadContext<RawRow, undefined, undefined>, repo: string) {
  return Effect.gen(function* () {
    const client = yield* GitHub
    yield* Sync.forEachPage(client.pulls(repo), (pulls) => Effect.gen(function* () {
      for (const { number } of pulls.items) {
        yield* Sync.forEachPage(client.pages(`/repos/${repo}/pulls/${number}/reviews`, githubRecord), (page) =>
          context.emit(toGitHubRows(page.items, repo, (review) => review.id, { pull_number: number })))
      }
    }))
  })
}
