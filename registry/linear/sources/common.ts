import { rawRows, type SourceContext, type TimestampRange } from '@chkit/plugin-sync'

import { createLinearClient, type ConnectionRequest, type LinearNode } from '../client.js'
import type { LinearConfig } from '../config.js'

export async function* readConnection(context: SourceContext, config: LinearConfig, request: ConnectionRequest) {
  const client = createLinearClient(context, config)
  for await (const page of client.connection(request)) yield { rows: linearRows(page.items) }
}

export function windowedConnection(request: ConnectionRequest, window: TimestampRange): ConnectionRequest {
  return { ...request, window, variables: { ...request.variables, from: window.from.toISOString(), to: window.to.toISOString() } }
}

export function linearRows(items: readonly LinearNode[]) {
  return rawRows(items, linearId)
}

export function linearId(item: LinearNode): string {
  return item.id
}
