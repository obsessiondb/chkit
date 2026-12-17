import { HttpError, paginate, type Fetch, type Page, type SourceContext, type TimestampRange } from '@chkit/plugin-sync'
import { z } from 'zod'

import { linearConfigSchema, type LinearConfig } from './config.js'

export type LinearNode = z.infer<typeof linearNode>
export type LinearSettings = Omit<z.output<typeof linearConfigSchema>, 'apiKey'>

export interface ConnectionRequest {
  query: string
  path: readonly string[]
  label: string
  variables?: Record<string, unknown>
  initial?: string
  window?: TimestampRange
}

export interface LinearClient {
  settings: LinearSettings
  connection(request: ConnectionRequest): AsyncGenerator<Page<LinearNode, string>>
  inline(value: unknown, label: string): Page<LinearNode, string>
}

interface GraphqlReply {
  body: unknown
  response: Response
}

const nonBlank = z.string().refine((value) => value.trim() !== '', 'must not be blank')
const linearNode = z.looseObject({ id: nonBlank })
const linearObject = z.looseObject({})
const connection = z.looseObject({
  nodes: z.array(linearNode),
  pageInfo: z.looseObject({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
})
const windowedNode = z.looseObject({ updatedAt: z.string().refine((value) => Number.isFinite(Date.parse(value)), 'must be a timestamp') })
const graphqlErrors = z.looseObject({ errors: z.array(z.unknown()).min(1) })
const graphqlResponse = z.looseObject({
  data: linearObject.nullish(),
  errors: z.array(z.looseObject({ extensions: z.looseObject({ code: z.unknown() }).nullish() })).optional(),
})

export function createLinearClient(context: SourceContext, config: LinearConfig): LinearClient {
  const { apiKey, ...settings } = linearConfigSchema.parse(config)
  return {
    settings,
    connection: (request) => paginate<LinearNode, string>({
      context, initial: request.initial, label: `POST /graphql ${request.label}`,
      fetchPage: (after) => readLinearPage(context.fetch, apiKey, request, after),
    }),
    inline: linearConnection,
  }
}

export async function readLinearPage(fetch: Fetch, apiKey: string, request: ConnectionRequest, after: string | undefined, signal?: AbortSignal) {
  const body = JSON.stringify({ query: request.query, variables: { ...request.variables, after: after ?? null } })
  const data = graphqlData(await post(fetch, apiKey, body, signal))
  const value = request.path.reduce<unknown>((value, field) => linearObject.parse(value)[field], data)
  const page = linearConnection(value, request.label)
  if (request.window) assertWindow(page.items, request.window, request.label)
  return page
}

async function post(fetch: Fetch, apiKey: string, body: string, signal?: AbortSignal): Promise<GraphqlReply> {
  try {
    const response = await fetch('https://api.linear.app/graphql', {
      method: 'POST', redirect: 'error', body, signal,
      headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
    })
    if (!response.ok) throw await HttpError.fromResponse(response)
    return { body: await response.json(), response }
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    if (error.status === 429) throw rateLimited(error.response, error.body)
    if (error.status !== 400) throw error
    const reply: unknown = await error.response.json().catch(() => undefined)
    if (!graphqlErrors.safeParse(reply).success) throw error
    return { body: reply, response: error.response }
  }
}

function graphqlData(reply: GraphqlReply): Record<string, unknown> {
  const { data, errors } = graphqlResponse.parse(reply.body)
  if (errors?.some((error) => error.extensions?.code === 'RATELIMITED')) {
    throw rateLimited(reply.response, JSON.stringify(reply.body))
  }
  if (errors?.length) throw new Error(`Linear GraphQL returned errors: ${JSON.stringify(errors)}`)
  if (!data) throw new Error('Linear GraphQL returned no data.')
  return data
}

/** Linear puts the wait in per-budget reset headers (epoch milliseconds). */
function rateLimited(response: Response, body: string): HttpError {
  const resets = ['requests', 'endpoint-requests', 'complexity'].flatMap((kind) => {
    if (response.headers.get(`x-ratelimit-${kind}-remaining`) !== '0') return []
    const reset = Number(response.headers.get(`x-ratelimit-${kind}-reset`))
    return Number.isFinite(reset) && reset > 0 ? [Math.max(0, reset - Date.now())] : []
  })
  return HttpError.withStatus(response, 429, { body, retryAfterMs: resets.length ? Math.max(...resets) : undefined })
}

export function linearConnection(value: unknown, label: string): Page<LinearNode, string> {
  const { nodes, pageInfo } = connection.parse(value)
  if (!pageInfo.hasNextPage) return { items: nodes, next: undefined }
  if (!pageInfo.endCursor?.trim()) throw new Error(`Linear ${label} returned no new cursor.`)
  return { items: nodes, next: pageInfo.endCursor }
}

function assertWindow(items: readonly LinearNode[], window: TimestampRange, label: string): void {
  for (const item of items) {
    const updated = Date.parse(windowedNode.parse(item).updatedAt)
    if (updated < window.from.getTime() || updated > window.to.getTime()) {
      throw new Error(`Linear ${label} has no updatedAt within the requested window.`)
    }
  }
}
