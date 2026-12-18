import { timestampWindow, type PipelineDefinition } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'

import { Linear, linearLayer } from './client.js'
import { linearConfig, type LinearConfig } from './config.js'
import { fullResources, linearStreamOptions, windowedResources } from './pipeline-options.js'
import { linearRows, windowedConnection } from './sources/common.js'
import { issueHistoryConnection } from './sources/issue-history.js'
import { completeIssue } from './sources/issues.js'

export function createLinearPipeline(config: LinearConfig = linearConfig): PipelineDefinition {
  const source = { ...config, start: new Date(config.start) }
  return Sync.definePipeline({
    id: source.sourceId, tags: ['provider:linear'], maxStreams: 1, maxFetches: 1,
    layer: linearLayer(source),
    streams: ({ defineStream }) => [
      ...windowedResources.map((resource) => defineStream({
        ...linearStreamOptions(source, resource),
        incremental: timestampWindow({ start: source.start, overlapMs: source.overlapMs }),
        read: ({ selection, emit }) => Effect.gen(function* () {
          const pages = yield* Linear
          yield* pages(windowedConnection(resource.connection, selection), (items) => Effect.gen(function* () {
            if (resource.resource !== 'issues') return yield* emit(linearRows(items))
            for (const issue of items) yield* emit(linearRows([yield* completeIssue(issue)]))
          }))
        }),
      })),
      ...fullResources.map((resource) => defineStream({
        ...linearStreamOptions(source, resource),
        read: ({ emit }) => Effect.gen(function* () {
          const pages = yield* Linear
          yield* pages(resource.connection, (items) => Effect.gen(function* () {
            if (resource.resource !== 'issue_history') return yield* emit(linearRows(items))
            for (const issue of items) yield* pages(issueHistoryConnection(issue), (history) => emit(linearRows(history)))
          }))
        }),
      })),
    ],
  })
}

export async function createLinearEffectPipeline(config: LinearConfig = linearConfig): Promise<PipelineDefinition> {
  return createLinearPipeline(config)
}

export const linearPipeline = createLinearPipeline()
