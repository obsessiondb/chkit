import { rawTable, type RawRow, type TimestampRange, type TimestampWindowState } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { GitHub, toGitHubRows } from '../client.js'

export const github_issuesRaw = rawTable({ database: 'default', name: 'github_issues_raw' })

export function readIssues(context: EffectReadContext<RawRow, TimestampRange, TimestampWindowState>, repo: string) {
  return Effect.gen(function* () {
    const client = yield* GitHub
    yield* Sync.forEachPage(client.issues(repo, context.selection), (page) =>
      context.emit(toGitHubRows(page.items, repo, (issue) => issue.number)))
  })
}
