import type { Query, QueryCallOptions, QueryClient as CoreQueryClient, QueryDefinition } from '@chkit/core'
import { Context, Effect, Schema, type Layer, type Scope } from 'effect'
import type { z } from 'zod'

import { effectReader, type EffectPartitionReadContext, type EffectReadContext } from './effect-reader.js'
import { openEffectServices, type EffectPipelineServices } from './effect-services.js'
import { classifyFailure } from './errors.js'
import { cursorState as legacyCursorState, fullSync } from './incremental.js'
import { assertPartitionKeys, partitionKey, type PartitionKeys } from './partitions.js'
import { openPipelineServices, pipelineServices } from './pipeline-services.js'
import { definePipeline as legacyDefinePipeline, defineStream as legacyDefineStream, type PipelineInput, type StreamInput } from './registry.js'
import { RequestRejected, type NativeRequests, type RequestOptions } from './source-context.js'
import type { AnyStreamDefinition, FailureClass, Fetch, PipelineDefinition, Row, StreamDefinition } from './types.js'

export class Requests extends Context.Service<Requests, NativeRequests>()('@chkit/plugin-sync/Requests') {}

export class QueryClient extends Context.Service<QueryClient, CoreQueryClient>()('@chkit/plugin-sync/QueryClient') {}

export interface EffectStreamInput<A extends Row, S, Q, E, R = never> extends Omit<StreamInput<A, S, Q>, 'read'> {
  read: (context: EffectReadContext<NoInfer<A>, NoInfer<Q>, NoInfer<S>>) => Effect.Effect<void, E, Requests | Scope.Scope | R>
}

interface FullEffectStreamInput<A extends Row, E, R> extends Omit<EffectStreamInput<A, undefined, undefined, E, R>, 'incremental'> {
  incremental?: undefined
}

export interface EffectPartitionedStreamInput<A extends Row, S, Q, K extends string, E, R = never>
  extends Omit<StreamInput<A, S, Q>, 'read'> {
  partitions: PartitionKeys<K>
  read: (context: EffectPartitionReadContext<NoInfer<A>, NoInfer<Q>, NoInfer<S>, NoInfer<K>>) => Effect.Effect<void, E, Requests | Scope.Scope | R>
}

interface FullEffectPartitionedStreamInput<A extends Row, K extends string, E, R>
  extends Omit<EffectPartitionedStreamInput<A, undefined, undefined, K, E, R>, 'incremental'> {
  incremental?: undefined
}

export const { defineStream, definePartitionedStream } = makeAuthor<never>()

export function definePipeline<R, E>(input: Omit<PipelineInput, 'streams'> & {
  layer: Layer.Layer<R, E>
  streams: (author: ReturnType<typeof makeAuthor<NoInfer<R>>>) => readonly AnyStreamDefinition[]
}): PipelineDefinition {
  const { layer, streams, ...options } = input
  const owner = Symbol(input.id)
  return {
    ...legacyDefinePipeline({ ...options, streams: streams(makeAuthor<R>(owner)) }),
    [openPipelineServices]: (signal) => openEffectServices(owner, layer, signal),
  }
}

function makeAuthor<R>(owner?: symbol) {
  function provide<E>(context: object, program: Effect.Effect<void, E, Requests | Scope.Scope | R>, requests: NativeRequests) {
    const reader = Effect.provideService(program, Requests, requests)
    if (owner === undefined) return reader as Effect.Effect<void, E, Scope.Scope>
    if (!(pipelineServices in context)) return Effect.die(new Error('Sync readers with a shared layer must run in their defining pipeline.'))
    const services = context[pipelineServices] as EffectPipelineServices<R>
    if (services.owner !== owner) return Effect.die(new Error('Sync readers with a shared layer must run in their defining pipeline.'))
    return Effect.flatMap(services.acquire, (provided) =>
      Effect.provideContext(reader, provided)) as Effect.Effect<void, unknown, Scope.Scope>
  }

  function defineStream<A extends Row, E>(input: FullEffectStreamInput<A, E, R>): StreamDefinition<A, undefined, undefined>
  function defineStream<A extends Row, S, Q, E>(input: EffectStreamInput<A, S, Q, E, R>): StreamDefinition<A, S, Q>
  function defineStream<A extends Row, S, Q, E>(
    input: EffectStreamInput<A, S, Q, E, R> | FullEffectStreamInput<A, E, R>,
  ): StreamDefinition<A, S, Q> | StreamDefinition<A, undefined, undefined> {
    if (input.incremental === undefined) return register({ ...input, incremental: fullSync() })
    return register(input)
  }

  function register<A extends Row, S, Q, E>(input: EffectStreamInput<A, S, Q, E, R>): StreamDefinition<A, S, Q> {
    return legacyDefineStream({
      ...input,
      read: (context) => effectReader(context, input.incremental, input.read, (program, requests) =>
        provide(context, program, requests)),
    })
  }

  function definePartitionedStream<A extends Row, const K extends string, E>(input: FullEffectPartitionedStreamInput<A, K, E, R>): StreamDefinition<A, undefined, undefined>
  function definePartitionedStream<A extends Row, S, Q, const K extends string, E>(input: EffectPartitionedStreamInput<A, S, Q, K, E, R>): StreamDefinition<A, S, Q>
  function definePartitionedStream<A extends Row, S, Q, K extends string, E>(
    input: EffectPartitionedStreamInput<A, S, Q, K, E, R> | FullEffectPartitionedStreamInput<A, K, E, R>,
  ): StreamDefinition<A, S, Q> | StreamDefinition<A, undefined, undefined> {
    if (input.incremental === undefined) return registerPartitioned({ ...input, incremental: fullSync() })
    return registerPartitioned(input)
  }

  function registerPartitioned<A extends Row, S, Q, K extends string, E>(
    input: EffectPartitionedStreamInput<A, S, Q, K, E, R>,
  ): StreamDefinition<A, S, Q> {
    assertPartitionKeys(input.partitions, input.id)
    const partitions = {
      ...input.partitions,
      keys: typeof input.partitions.keys === 'function' ? input.partitions.keys : [...input.partitions.keys],
    }
    return {
      ...legacyDefineStream({
        ...input,
        read: (context) => effectReader(context, input.incremental, ({ emit: _emit, checkpoint: _checkpoint, ...reader }, commit) => {
          if (!(partitionKey in context)) throw new Error('Partition readers must be started by the Sync runtime.')
          return input.read({ ...reader, partitionKey: context[partitionKey] as K, commit })
        }, (program, requests) => provide(context, program, requests)),
      }),
      partitions,
    }
  }

  return { defineStream, definePartitionedStream }
}

export function cursorState<S, I>(options: { id: string; version: number; schema: Schema.Codec<S, I> }) {
  const encode = Schema.encodeSync(options.schema)
  const json = Schema.decodeUnknownSync(Schema.Json)
  return {
    ...legacyCursorState({ id: options.id, version: options.version, parse: Schema.decodeUnknownSync(options.schema) }),
    encodeState: (state: S) => json(encode(state)),
  }
}

export function request<A, E>(
  label: string,
  options: RequestOptions<E>,
  call: (signal: AbortSignal, fetch: Fetch) => Promise<A>,
): Effect.Effect<A, E, Requests> {
  return runRequest<A, E>((services, signal) => services.request(label, options, call, signal))
}

function fetchRequest(
  url: string | URL,
  init: RequestInit | undefined,
  options: { replay: 'safe' | 'never' },
) {
  return runRequest<Response, unknown>((services, signal) => services.fetchRequest(url, init, options, signal))
}

function runRequest<A, E>(call: (services: NativeRequests, signal: AbortSignal) => Promise<A>) {
  return Effect.flatMap(Requests, (services) => Effect.tryPromise({
    try: (signal) => call(services, signal),
    catch: (cause) => cause,
  }).pipe(Effect.catch((cause) =>
    cause instanceof RequestRejected ? Effect.fail(cause.error as E) : Effect.die(cause),
  )))
}

type Input<S extends z.ZodRawShape> = Parameters<Query<S>>[0]
type QueryOptions = Omit<QueryCallOptions, 'client' | 'abort_signal'>
type QueryArgs<S extends z.ZodRawShape> = undefined extends Input<S>
  ? [params?: Input<S>, options?: QueryOptions]
  : [params: Input<S>, options?: QueryOptions]
type Callable<S extends z.ZodRawShape, A> = QueryDefinition<S> &
  ((params: QueryArgs<S>[0], options: QueryCallOptions) => Promise<A[]>)

export function query<S extends z.ZodRawShape, A>(definition: Callable<S, A>, ...args: NoInfer<QueryArgs<S>>) {
  return Effect.gen(function* () {
    const client = yield* QueryClient
    return yield* Effect.tryPromise({
      try: (signal) => definition(args[0], { ...args[1], client, abort_signal: signal }),
      catch: (cause) => cause instanceof Error ? cause : new Error('Sync query failed.', { cause }),
    })
  })
}

export const Sync = { defineStream, definePartitionedStream, definePipeline, cursorState, request, fetch: fetchRequest, query, QueryClient, classifyFailure }

export type { EffectPartitionReadContext, EffectReadContext, FailureClass, PartitionKeys, RequestOptions }
