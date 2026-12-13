import type { Query, QueryCallOptions, QueryClient as CoreQueryClient, QueryDefinition } from '@chkit/core'
import { Context, Effect, Schema, type Scope } from 'effect'
import type { z } from 'zod'

import { effectReader, type EffectReadContext } from './effect-reader.js'
import { classifyFailure } from './errors.js'
import { cursorState as legacyCursorState, fullSync } from './incremental.js'
import { defineStream as legacyDefineStream, type StreamInput } from './registry.js'
import { RequestRejected, type NativeRequests, type RequestOptions } from './source-context.js'
import type { FailureClass, Fetch, Row, StreamDefinition } from './types.js'

export class Requests extends Context.Service<Requests, NativeRequests>()('@chkit/plugin-sync/Requests') {}

export class QueryClient extends Context.Service<QueryClient, CoreQueryClient>()('@chkit/plugin-sync/QueryClient') {}

export interface EffectStreamInput<A extends Row, S, Q, E> extends Omit<StreamInput<A, S, Q>, 'read'> {
  read: (context: EffectReadContext<NoInfer<A>, NoInfer<Q>, NoInfer<S>>) => Effect.Effect<void, E, Requests | Scope.Scope>
}

interface FullEffectStreamInput<A extends Row, E> extends Omit<EffectStreamInput<A, undefined, undefined, E>, 'incremental'> {
  incremental?: undefined
}

export function defineStream<A extends Row, E>(input: FullEffectStreamInput<A, E>): StreamDefinition<A, undefined, undefined>
export function defineStream<A extends Row, S, Q, E>(input: EffectStreamInput<A, S, Q, E>): StreamDefinition<A, S, Q>
export function defineStream<A extends Row, S, Q, E>(
  input: EffectStreamInput<A, S, Q, E> | FullEffectStreamInput<A, E>,
): StreamDefinition<A, S, Q> | StreamDefinition<A, undefined, undefined> {
  if (input.incremental === undefined) return register({ ...input, incremental: fullSync() })
  return register(input)
}

function register<A extends Row, S, Q, E>(input: EffectStreamInput<A, S, Q, E>): StreamDefinition<A, S, Q> {
  return legacyDefineStream({
    ...input,
    read: (context) => effectReader(context, input.incremental, input.read, (program, requests) =>
      Effect.provideService(program, Requests, requests)),
  })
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
      catch: (cause) => cause,
    })
  })
}

export const Sync = { defineStream, cursorState, request, fetch: fetchRequest, query, QueryClient, classifyFailure }

export type { EffectReadContext, FailureClass, RequestOptions }
