export const openPipelineServices = Symbol('openPipelineServices')
export const pipelineServices = Symbol('pipelineServices')

export interface PipelineServices {
  value: unknown
  close(): Promise<void>
}
