import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { GitHub, toGitHubRows } from '../client.js'

export const github_pullRequestsRaw = rawTable({ database: 'default', name: 'github_pull_requests_raw' })

export function readPullRequests(context: EffectReadContext<RawRow, undefined, undefined>, repo: string) {
  return Effect.gen(function* () {
    const client = yield* GitHub
    yield* Sync.forEachPage(client.pulls(repo), (page) =>
      context.emit(toGitHubRows(page.items, repo, (pull) => pull.number)))
  })
}
