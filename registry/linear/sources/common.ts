import { rawRows, type TimestampRange } from '@chkit/plugin-sync'
import type { ConnectionRequest, LinearNode } from '../client.js'

export function windowedConnection(request: ConnectionRequest, window: TimestampRange): ConnectionRequest {
  return { ...request, window, variables: { ...request.variables, from: window.from.toISOString(), to: window.to.toISOString() } }
}

export function linearRows(items: readonly LinearNode[]) {
  return rawRows(items, (item) => item.id)
}
