import { definePipeline, defineStream, fullSync, type PipelineDefinition } from '@chkit/plugin-sync'

import { linearConfig, type LinearConfig } from './config.js'
import { fullResources, linearPipelineOptions, linearStreamOptions, linearTimestampWindow, windowedResources } from './pipeline-options.js'

export function createLinearPipeline(config: LinearConfig = linearConfig): PipelineDefinition {
  const source = snapshotConfig(config)
  return definePipeline({
    ...linearPipelineOptions(source),
    streams: [
      ...windowedResources.map(({ read, ...resource }) => defineStream({
        ...linearStreamOptions(source, resource),
        incremental: linearTimestampWindow(source),
        read: (context) => read(context, source),
      })),
      ...fullResources.map(({ read, ...resource }) => defineStream({
        ...linearStreamOptions(source, resource),
        incremental: fullSync(),
        read: (context) => read(context, source),
      })),
    ],
  })
}

export async function createLinearEffectPipeline(config: LinearConfig = linearConfig): Promise<PipelineDefinition> {
  const source = snapshotConfig(config)
  const { buildLinearEffectPipeline } = await import('./effect-pipeline.js')
  return buildLinearEffectPipeline(source)
}

export const linearPipeline = createLinearPipeline()

function snapshotConfig(config: LinearConfig): LinearConfig {
  return { ...config, start: new Date(config.start) }
}
