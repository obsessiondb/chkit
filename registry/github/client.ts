import { rawRows, type RawRow, type TimestampRange } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Context, Data, Effect, Layer, Schema } from 'effect'
import { HttpBody, HttpClient, HttpClientRequest as Request } from 'effect/http'
import type { z } from 'zod'

import { githubConfigSchema, type GitHubConfig } from './config.js'

export const githubId = Schema.Int.check(Schema.isGreaterThan(0))
export const githubRecord = Schema.Struct({ id: githubId })
const parent = Schema.Struct({ number: githubId, pull_request: Schema.optionalKey(Schema.Unknown) })
export type GitHubParent = typeof parent.Type
const updated = Schema.Struct({ updated_at: Schema.String })
const graphqlResponse = Schema.Struct({
  data: Schema.optionalKey(Schema.Unknown),
  errors: Schema.optionalKey(Schema.Array(Schema.Struct({
    type: Schema.optionalKey(Schema.String), message: Schema.optionalKey(Schema.String),
  }))),
})
const apiUrl = 'https://api.github.com'
interface PageOptions { accept?: string; params?: Record<string, string> }

export class GitHub extends Context.Service<GitHub, ReturnType<typeof createGitHubClient>>()('github/Client') {}

export function githubLayer(config: GitHubConfig) {
  return Layer.effect(GitHub, Effect.gen(function* () {
    const parsed = githubConfigSchema.safeParse(config)
    if (!parsed.success) return yield* Effect.fail(parsed.error)
    return createGitHubClient(parsed.data)
  }))
}

class GitHubRateLimit extends Data.TaggedError('GitHubRateLimit')<{
  retryAfterMs: number
}> {}

function request(operation: 'github.rest' | 'github.graphql', input: Request.HttpClientRequest) {
  return Sync.requestEffect(operation, {
    replay: 'safe', status: 'manual',
    classify: (error, facts) => error instanceof GitHubRateLimit
      ? { kind: 'rate_limited', retryAfterMs: facts.retryAfterMs ?? error.retryAfterMs }
      : facts.classification,
  }, Effect.gen(function* () {
    const response = yield* HttpClient.execute(input)
    const { status, headers } = response
    const limited = headers['x-ratelimit-remaining'] === '0' || headers['retry-after'] !== undefined
    const reset = Number(headers['x-ratelimit-reset'])
    const retryAfterMs = Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - Date.now()) : 60_000
    if (status === 403 || status === 429) {
      if (limited) return yield* new GitHubRateLimit({ retryAfterMs })
      const body = yield* response.text
      if (/secondary rate limit/i.test(body) || /"type"\s*:\s*"RATE_LIMITED"/.test(body)) return yield* new GitHubRateLimit({ retryAfterMs })
    }
    if (status >= 400) return yield* Effect.fail(new Error('GitHub request failed.'))
    const body = yield* response.json
    if (operation === 'github.rest') return { data: body, link: headers.link }
    if (!Schema.is(graphqlResponse)(body)) return yield* Effect.fail(new Error('Invalid GitHub GraphQL response.'))
    if (body.errors?.length) {
      if (limited || body.errors.some((error) => error.type === 'RATE_LIMITED' || /secondary rate limit/i.test(error.message ?? ''))) {
        return yield* new GitHubRateLimit({ retryAfterMs })
      }
      return yield* Effect.fail(new Error('GitHub GraphQL returned errors.'))
    }
    return { data: body.data, link: undefined }
  }))
}

export function createGitHubClient({ token, pageSize }: z.output<typeof githubConfigSchema>) {
  const Authorization = `Bearer ${token}`
  function pages<S extends Schema.Constraint>(path: string, item: S, options: PageOptions = {}) {
    const first = new URL(`${apiUrl}${path}`)
    for (const [key, value] of Object.entries({ ...options.params, per_page: String(pageSize) })) first.searchParams.set(key, value)
    const headers = { Authorization, Accept: options.accept ?? 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
    const valid = Schema.is(Schema.Array(item))
    return (cursor = first.toString()) => Effect.gen(function* () {
      const { data, link } = yield* request('github.rest', Request.get(cursor, { headers }))
      if (!valid(data)) return yield* Effect.fail(new Error('Invalid GitHub REST collection, expected an array of resource objects.'))
      const next = yield* Effect.try({ try: () => nextLink(link, cursor), catch: () => new Error('Invalid GitHub next page URL.') })
      if (next === first.toString()) return yield* Effect.fail(new Error('GitHub repeated its initial page.'))
      return { items: data, next }
    })
  }
  return {
    pageSize, pages,
    issues(repo: string, window?: TimestampRange) {
      const fetchPage = pages(`/repos/${repo}/issues`, parent, { params: {
        state: 'all', sort: 'updated', direction: 'asc', ...(window ? { since: window.from.toISOString() } : {}),
      } })
      return (cursor?: string) => Effect.gen(function* () {
        const page = yield* fetchPage(cursor)
        const issues = page.items.filter((item) => item.pull_request === undefined)
        return { ...page, items: window ? yield* updatedItems(issues, window) : issues }
      })
    },
    pulls: (repo: string) => pages(`/repos/${repo}/pulls`, parent, { params: { state: 'all', sort: 'updated', direction: 'asc' } }),
    graphql: (query: string, variables: Record<string, unknown>) => Effect.gen(function* () {
      const body = yield* HttpBody.json({ query, variables })
      const response = yield* request('github.graphql', Request.post(`${apiUrl}/graphql`, { body, headers: { Authorization, Accept: 'application/json' } }))
      return response.data
    }),
  }
}

/** Provider data stays intact; repository and parent keys live outside it for warehouse joins. */
export function toGitHubRows<T>(
  items: readonly T[], repo: string, identify: (item: T) => string | number,
  parent?: { issue_number: number } | { pull_number: number },
): RawRow[] {
  const number = parent && ('pull_number' in parent ? parent.pull_number : parent.issue_number)
  return rawRows(items.map((data) => ({ repository: repo, ...parent, data })), ({ data }) =>
    JSON.stringify([repo, ...(number === undefined ? [] : [number]), identify(data)]))
}

export function updatedItems<T>(items: readonly T[], window: TimestampRange) {
  const selected: T[] = []
  for (const item of items) {
    const time = Schema.is(updated)(item) ? Date.parse(item.updated_at) : NaN
    if (!Number.isFinite(time)) return Effect.fail(new Error('Invalid GitHub updated_at.'))
    if (time >= window.from.getTime() && time <= window.to.getTime()) selected.push(item)
  }
  return Effect.succeed(selected)
}

export function pullNumber(pullRequestUrl: string, repo: string): number | undefined {
  if (!URL.canParse(pullRequestUrl)) return undefined
  const url = new URL(pullRequestUrl)
  const prefix = `/repos/${repo}/pulls/`
  const value = url.pathname.slice(prefix.length)
  if (url.origin !== apiUrl || !url.pathname.toLowerCase().startsWith(prefix.toLowerCase()) || !/^[1-9]\d*$/.test(value)) {
    return undefined
  }
  return Number.isSafeInteger(Number(value)) ? Number(value) : undefined
}

function nextLink(header: string | undefined, current: string): string | undefined {
  for (const link of header?.matchAll(/<([^>]*)>((?:[^",]|"(?:\\.|[^"\\])*")*)/g) ?? []) {
    const value = link[1]
    const parameters = link[2] ?? ''
    const relation = [...parameters.matchAll(/;\s*([^=;\s]+)\s*(?:=\s*("(?:\\.|[^"\\])*"|[^;\s]+))?/g)]
      .find((parameter) => parameter[1]?.toLowerCase() === 'rel')?.[2]
    if (value === undefined || !relation) continue
    const relations = relation.startsWith('"') ? relation.slice(1, -1).replace(/\\(.)/g, '$1') : relation
    if (!relations.toLowerCase().split(/\s+/).includes('next')) continue
    if (!URL.canParse(value, current)) throw new Error('GitHub next page has an invalid URL.')
    const next = new URL(value, current)
    if (next.origin !== apiUrl || next.username || next.password || next.hash) throw new Error('GitHub next page has an unexpected origin.')
    return next.toString()
  }
  return undefined
}
