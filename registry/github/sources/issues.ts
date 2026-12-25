import { rawTable, type RawRow, type TimestampRange, type TimestampWindowState } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'

import { GitHub, toGitHubRows } from '../client.js'

export const github_issuesRaw = rawTable({ database: 'default', name: 'github_issues_raw' })

export function readIssues({ emit, selection }: EffectReadContext<RawRow, TimestampRange, TimestampWindowState>, repo: string) {
  return GitHub.use((client) =>
    Sync.forEachPage(
      client.issues(repo, selection),
      ({ items }) => emit(toGitHubRows(items, repo, (issue) => issue.number)),
    )
  )
}
