import { Cause, Deferred, Effect, Exit, Queue, Scope } from 'effect'

import { describeError } from './errors.js'
import { isolateLogger } from './logger.js'
import { readerCheckpoint, snapshotState, type ReaderCheckpoint } from './reader-checkpoint.js'
import { READER_SHUTDOWN_GRACE_MS, shutdownReader } from './reader-lifecycle.js'
import { nativeRequests, type NativeRequests } from './source-context.js'
import type { IncrementalStrategy, ReadContext, Row, SourceChunk } from './types.js'

export interface EffectReadContext<TRow extends Row, TSelection, TState>
  extends Omit<ReadContext<TSelection, TState>, 'attempt' | 'fetch'> {
  /** Submit rows to normal batching, optionally with a checkpoint candidate and stable interval id. */
  emit(rows: readonly TRow[], options?: { state?: TState; id?: string }): Effect.Effect<void, unknown>
  /** Flush preceding rows and await confirmed publication and checkpoint append. */
  checkpoint(state: TState): Effect.Effect<void, unknown>
}

type Commit<A extends Row, S> = (rows: readonly A[], options: { id: string; state: S }) => Effect.Effect<void, unknown>

export interface EffectPartitionReadContext<A extends Row, Q, S, K extends string>
  extends Omit<EffectReadContext<A, Q, S>, 'emit' | 'checkpoint'> {
  partitionKey: K
  /** Publish one source interval and wait for its receipt and durable checkpoint acknowledgement. */
  commit: Commit<A, S>
}

type ReaderContext<Q, S> = ReadContext<Q, S> & { [nativeRequests]?: NativeRequests }
type Chunk<A extends Row, S> = SourceChunk<A, S> & { [readerCheckpoint]?: ReaderCheckpoint }

interface Delivery<A extends Row, S> {
  chunk: Chunk<A, S>
  pulled: Deferred.Deferred<void>
}

export function effectReader<A extends Row, S, Q, E, R>(
  context: ReaderContext<Q, S>,
  strategy: IncrementalStrategy<S, Q>,
  read: (context: EffectReadContext<A, Q, S>, commit: Commit<A, S>) => Effect.Effect<void, E, R>,
  provide: (effect: Effect.Effect<void, E, R>, requests: NativeRequests) => Effect.Effect<void, unknown, Scope.Scope>,
): AsyncIterable<SourceChunk<A, S>> & { [shutdownReader]: () => Promise<Error | undefined> } {
  const requests = context[nativeRequests]
  if (!requests) throw new Error('Native Sync readers require the Sync runtime or createReadContext().')

  const closed = new AbortController()
  const signal = AbortSignal.any([context.signal, closed.signal])
  const queue = Effect.runSync(Queue.bounded<Delivery<A, S> | { exit: Exit.Exit<void, unknown> }>(1))
  let emitting = false
  const publish = (makeChunk: () => Chunk<A, S>, committed?: Deferred.Deferred<void>) => Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        if (emitting) throw new Error('Concurrent emissions within a Sync reader are unsupported.')
        const chunk = makeChunk()
        emitting = true
        return chunk
      },
      catch: (cause) => cause,
    }),
    (chunk) => Effect.gen(function* () {
      const pulled = yield* Deferred.make<void>()
      yield* Queue.offer(queue, { chunk, pulled })
      yield* Deferred.await(pulled)
      if (committed) yield* Deferred.await(committed)
    }),
    () => Effect.sync(() => { emitting = false }),
  )
  const { streamId, logger, selection, state, cutoff } = context
  const commit: Commit<A, S> = (rows, { id, state }) => Effect.gen(function* () {
    const committed = yield* Deferred.make<void>()
    yield* publish(() => {
      if (typeof id !== 'string' || id.length === 0 || id.length > 1024) {
        throw new Error('A partition commit requires a stable source interval id of 1 to 1024 characters.')
      }
      const value = state === undefined ? undefined : snapshotState(strategy, state)
      if (value !== undefined) strategy.parseState(structuredClone(value))
      return {
        id,
        rows,
        [readerCheckpoint]: {
          value,
          committed: () => { Effect.runSync(Deferred.succeed(committed, undefined)) },
        },
      }
    }, committed)
  })
  const program = Effect.suspend(() => provide(read({
    streamId, logger, selection, state, cutoff, signal,
    emit: (rows, options) => publish(() => ({
      rows,
      ...(options?.id === undefined ? {} : { id: options.id }),
      ...(options?.state === undefined ? {} : {
        [readerCheckpoint]: { value: snapshotState(strategy, options.state) },
      }),
    })),
    checkpoint: (candidate) => Effect.gen(function* () {
      if (candidate === undefined) return yield* Effect.fail(new Error('A checkpoint requires state.'))
      const committed = yield* Deferred.make<void>()
      yield* publish(() => ({
        rows: [],
        [readerCheckpoint]: {
          value: snapshotState(strategy, candidate),
          committed: () => { Effect.runSync(Deferred.succeed(committed, undefined)) },
        },
      }), committed)
    }),
  }, commit), requests))
  const scope = Scope.makeUnsafe()
  let finished: Promise<Exit.Exit<void, unknown>> | undefined
  let bodyExit: Exit.Exit<void, unknown> | undefined
  let cleanup: Promise<Error | undefined> | undefined

  function shutdown() {
    if (!cleanup) {
      cleanup = closeAfterUnwind(scope, finished ?? Promise.resolve(Exit.interrupt())).then((error) => {
        closed.abort()
        if (error) isolateLogger(logger).warn(error.message, { streamId })
        return error
      })
      if (!bodyExit) closed.abort()
    }
    return cleanup
  }

  async function* chunks() {
    signal.throwIfAborted()
    finished = Effect.runPromiseExit(Effect.provideService(program, Scope.Scope, scope), { signal })
    void finished.then((exit) => {
      bodyExit = exit
      return Effect.runPromise(Queue.offer(queue, { exit }), { signal })
    }).catch(() => undefined)

    try {
      while (true) {
        const next = await Effect.runPromise(Queue.take(queue), { signal })
        if ('exit' in next) {
          if (Exit.isFailure(next.exit)) {
            throw Cause.squash(next.exit.cause) ?? new Error('The native Sync reader failed without an error.')
          }
          const error = await shutdown()
          if (error) throw error
          return
        }
        yield next.chunk
        Effect.runSync(Deferred.succeed(next.pulled, undefined))
      }
    } finally {
      void shutdown()
    }
  }

  return Object.assign(chunks(), { [shutdownReader]: shutdown })
}

async function closeAfterUnwind(
  scope: Scope.Closeable,
  finished: Promise<Exit.Exit<unknown, unknown>>,
): Promise<Error | undefined> {
  // Leave the ordered cleanup running after the grace so a body that finally
  // unwinds still releases its scope, with its resources open until then.
  const closing = finished
    .then((exit) => Effect.runPromiseExit(Scope.close(scope, exit)))
    .then((result) => {
      if (Exit.isSuccess(result)) return undefined
      const cause = Cause.squash(result.cause)
      return new Error(`Native Sync reader cleanup failed: ${describeError(cause)}`, { cause })
    })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<Error>((resolve) => {
    timer = setTimeout(() => resolve(new Error('Native Sync reader cleanup timed out.')), READER_SHUTDOWN_GRACE_MS)
  })
  return Promise.race([closing, timeout]).finally(() => clearTimeout(timer))
}
