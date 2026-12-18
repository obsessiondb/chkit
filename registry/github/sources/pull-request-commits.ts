import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

import { GitHub, toGitHubRows } from '../client.js'

export const github_pullRequestCommitsRaw = rawTable({ database: 'default', name: 'github_pull_request_commits_raw' })

// The REST PR commits endpoint caps results at 250. Request only the two desired fields through GraphQL.
const commitsQuery = `query PullRequestCommits($owner: String!, $repo: String!, $number: Int!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      commits(first: $first, after: $after) {
        totalCount
        nodes { commit { oid message } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`

const commitsData = Schema.Struct({
  repository: Schema.Struct({
    pullRequest: Schema.Struct({
      commits: Schema.Struct({
        totalCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        nodes: Schema.Array(Schema.Struct({ commit: Schema.Struct({ oid: Schema.String.check(Schema.isPattern(/\S/)), message: Schema.String }) })),
        pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
      }),
    }),
  }),
})

export function readPullRequestCommits(context: EffectReadContext<RawRow, undefined, undefined>, repo: string) {
  return Effect.gen(function* () {
    const client = yield* GitHub
    const [owner, name] = repo.split('/')
    yield* Sync.forEachPage(client.pulls(repo), (pulls) => Effect.gen(function* () {
      for (const { number } of pulls.items) {
        let expectedCount: number | undefined
        const seenShas = new Set<string>()
        yield* Sync.forEachPage((after) => Effect.gen(function* () {
          const data = yield* client.graphql(commitsQuery, { owner, repo: name, number, first: client.pageSize, after: after ?? null })
          if (!Schema.is(commitsData)(data)) return yield* Effect.fail(new Error('Invalid GitHub commit connection.'))
          const { totalCount, nodes, pageInfo } = data.repository.pullRequest.commits
          if (expectedCount !== undefined && totalCount !== expectedCount) return yield* Effect.fail(new Error('GitHub PR commit count changed during pagination; replay this stream.'))
          if (pageInfo.hasNextPage && !pageInfo.endCursor?.trim()) return yield* Effect.fail(new Error('GitHub commits have no continuation cursor.'))
          const next = pageInfo.hasNextPage ? pageInfo.endCursor : undefined
          const items = nodes.map(({ commit }) => ({ sha: commit.oid, message: commit.message }))
          for (const commit of items) {
            if (seenShas.has(commit.sha)) return yield* Effect.fail(new Error('GitHub PR commits repeated a SHA; replay this stream.'))
            seenShas.add(commit.sha)
          }
          if (seenShas.size > totalCount || (!next && seenShas.size !== totalCount)) return yield* Effect.fail(new Error('GitHub PR commits ended without the advertised complete collection.'))
          expectedCount = totalCount
          return { items, next }
        }), ({ items }) => context.emit(toGitHubRows(items, repo, (commit) => commit.sha, { pull_number: number })))
      }
    }))
  })
}
