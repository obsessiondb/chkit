import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'

import { GitHub, toGitHubRows } from '../client.js'

export const github_pullRequestsRaw = rawTable({ database: 'default', name: 'github_pull_requests_raw' })

export function readPullRequests({ emit }: EffectReadContext<RawRow>, repo: string) {
  return GitHub.use((client) =>
    Sync.forEachPage(
      client.pulls(repo),
      ({ items }) => emit(toGitHubRows(items, repo, (pull) => pull.number)),
    )
  )
}
