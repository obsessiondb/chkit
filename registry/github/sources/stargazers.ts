import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Schema } from 'effect'

import { GitHub, githubRecord, toGitHubRows } from '../client.js'

const stargazer = Schema.Struct({ user: githubRecord })

export const github_stargazersRaw = rawTable({ database: 'default', name: 'github_stargazers_raw' })

export function readStargazers({ emit }: EffectReadContext<RawRow>, repo: string) {
  return GitHub.use((client) =>
    Sync.forEachPage(
      client.pages(`/repos/${repo}/stargazers`, stargazer, { accept: 'application/vnd.github.star+json' }),
      ({ items }) => emit(toGitHubRows(items, repo, (star) => star.user.id)),
    )
  )
}
