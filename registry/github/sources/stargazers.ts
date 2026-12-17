import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

import { GitHub, githubRecord, toGitHubRows } from '../client.js'

const stargazer = Schema.Struct({ user: githubRecord })

export const github_stargazersRaw = rawTable({ database: 'default', name: 'github_stargazers_raw' })

export function readStargazers(context: EffectReadContext<RawRow, undefined, undefined>, repo: string) {
  return Effect.gen(function* () {
    const client = yield* GitHub
    yield* Sync.forEachPage(client.pages(`/repos/${repo}/stargazers`, stargazer, { accept: 'application/vnd.github.star+json' }), (page) =>
      context.emit(toGitHubRows(page.items, repo, (star) => star.user.id)))
  })
}
