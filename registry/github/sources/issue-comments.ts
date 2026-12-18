import { rawTable, type RawRow, type TimestampRange, type TimestampWindowState } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { GitHub, githubRecord, toGitHubRows, updatedItems } from '../client.js'

export const github_issueCommentsRaw = rawTable({ database: 'default', name: 'github_issue_comments_raw' })

export function readIssueComments(context: EffectReadContext<RawRow, TimestampRange, TimestampWindowState>, repo: string) {
  return Effect.gen(function* () {
    const client = yield* GitHub
    // Discover all issue parents: a recent comment need not imply a recent parent update.
    yield* Sync.forEachPage(client.issues(repo), (issues) => Effect.gen(function* () {
      for (const { number } of issues.items) {
        yield* Sync.forEachPage(client.pages(`/repos/${repo}/issues/${number}/comments`, githubRecord, { params: { since: context.selection.from.toISOString() } }), (page) => Effect.gen(function* () {
          yield* context.emit(toGitHubRows(yield* updatedItems(page.items, context.selection), repo, (comment) => comment.id, { issue_number: number }))
        }))
      }
    }))
  })
}
