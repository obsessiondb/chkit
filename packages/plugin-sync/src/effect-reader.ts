import { Cause, Context, Deferred, Effect, Exit, Queue, Scope } from 'effect'

import { inRequest, readerFailure, requestDiagnostic } from './effect-request.js'
import { describeError } from './errors.js'
import { isolateLogger } from './logger.js'
import { DEFAULT_MAX_CHUNK_ROWS, snapshotNativeRows } from './native-rows.js'
import { partitionKey } from './partitions.js'
import { partitionBudget, readerCheckpoint, snapshotState, type PartitionBudget, type ReaderCheckpoint } from './reader-checkpoint.js'
import { READER_SHUTDOWN_GRACE_MS, shutdownReader } from './reader-lifecycle.js'
import { nativeRequests, type NativeRequests } from './source-context.js'
import type { IncrementalStrategy, ReadContext, Row, SourceChunk } from './types.js'

type Operation = 'emit' | 'checkpoint' | 'commit'
type Reason = 'concurrent' | 'invalid_options' | 'invalid_id' | 'invalid_state' | 'invalid_rows' | 'too_many_rows'

export class PublicationError extends Error {
  readonly _tag = 'PublicationError'

  constructor(readonly operation: Operation, readonly reason: Reason, message: string) {
    super(message)
    this.name = this._tag
  }
}

export interface EffectReadContext<TRow extends Row, TSelection = undefined, TState = undefined>
  extends Omit<ReadContext<TSelection, TState>, 'attempt' | 'fetch'> {
  /** Submit rows to normal batching, optionally with a checkpoint candidate and stable interval id. */
  emit(rows: readonly TRow[], options?: { state?: TState; id?: string }): Effect.Effect<void, PublicationError>
  /** Flush preceding rows and await confirmed publication and checkpoint append. */
  checkpoint(state: TState): Effect.Effect<void, PublicationError>
}

type Commit<A extends Row, S> = (rows: readonly A[], options: { id: string; state: S }) => Effect.Effect<void, PublicationError>

export interface EffectPartitionReadContext<A extends Row, Q, S, K extends string>
  extends Omit<EffectReadContext<A, Q, S>, 'emit' | 'checkpoint'> {
  partitionKey: K
  /** Await one write and journal acknowledgement without changing state. Use a stable interval id or replay identical rows. */
  emit<Options extends { id: string }>(
    rows: readonly A[],
    options?: Options & Record<Exclude<keyof Options, 'id'>, never>,
  ): Effect.Effect<void, PublicationError>
  /** Journal the new cursor immediately after the preceding writes, even with no rows. */
  checkpoint(state: Exclude<S, undefined>): Effect.Effect<void, PublicationError>
  /** Publish one source interval and wait for its receipt and durable checkpoint acknowledgement. */
  commit: Commit<A, S>
}

type ReaderContext<Q, S> = ReadContext<Q, S> & { [nativeRequests]?: NativeRequests; [partitionBudget]?: PartitionBudget }
type Chunk<A extends Row, S> = SourceChunk<A, S> & { [readerCheckpoint]?: ReaderCheckpoint }

interface Delivery<A extends Row, S> {
  chunk: Chunk<A, S>
  pulled: Deferred.Deferred<void>
}

export function effectReader<A extends Row, S, Q, E, R>(
  context: ReaderContext<Q, S>,
  strategy: IncrementalStrategy<S, Q>,
  maxRows = DEFAULT_MAX_CHUNK_ROWS,
  read: (context: EffectReadContext<A, Q, S>, commit: Commit<A, S>) => Effect.Effect<void, E, R>,
  provide: (effect: Effect.Effect<void, E, R>, requests: NativeRequests) => Effect.Effect<void, unknown, Scope.Scope>,
): AsyncIterable<SourceChunk<A, S>> & { [shutdownReader]: () => Promise<Error | undefined> } {
  const requests = context[nativeRequests]
  if (!requests) throw new Error('Native Sync readers require the Sync runtime or createReadContext().')

  const closed = new AbortController()
  const signal = AbortSignal.any([context.signal, closed.signal])
  const queue = Effect.runSync(Queue.bounded<Delivery<A, S> | { exit: Exit.Exit<void, unknown> }>(1))
  const partitioned = partitionKey in context
  let usesSplitPublication = false
  let rejected: PublicationError | undefined
  const assertPublishable = () => {
    if (usesSplitPublication && rejected) throw rejected
  }
  let emitting = false
  const { streamId, logger, selection, state, cutoff } = context
  const publish = (operation: Operation, rows: readonly A[], options?: { id?: string; state?: S }) => Effect.gen(function* () {
    if (yield* inRequest) return yield* Effect.die(new Error('Publish rows and checkpoints outside requestEffect.'))
    context[partitionBudget]?.(operation)
    if (partitioned && operation !== 'commit') usesSplitPublication = true
    if (usesSplitPublication && rejected) return yield* Effect.fail(rejected)
    const committed = operation === 'emit' && !partitioned ? undefined : yield* Deferred.make<void>()
    yield* Effect.acquireUseRelease(
      Effect.try({
        try: () => {
          if (emitting) throw new PublicationError(operation, 'concurrent', 'Concurrent emissions within a Sync reader are unsupported.')
          const partitionEmit = partitioned && operation === 'emit'
          const namedEmit = partitionEmit && options !== undefined
          if (namedEmit && (!options || typeof options !== 'object' || 'state' in options ||
            !Object.hasOwn(options, 'id') || Reflect.ownKeys(options).length !== 1)) {
            throw new PublicationError(operation, 'invalid_options', 'Partition emit accepts only { id }. Use checkpoint or commit for state.')
          }
          const id = options?.id
          if ((operation === 'commit' || namedEmit || id !== undefined) && (typeof id !== 'string' || id.length === 0 || id.length > 1024)) {
            throw new PublicationError(operation, 'invalid_id', 'Provide a stable source interval id of 1 to 1024 characters.')
          }
          if (!Array.isArray(rows)) throw new PublicationError(operation, 'invalid_rows', 'Provide an array of rows.')
          if (rows.length > maxRows) throw new PublicationError(operation, 'too_many_rows', `Yield smaller chunks or raise budget.maxChunkRows above ${maxRows}.`)
          const candidate = partitionEmit ? undefined : options?.state
          if (candidate === undefined && operation === 'checkpoint') {
            throw new PublicationError(operation, 'invalid_state', 'A checkpoint requires state.')
          }
          const value = candidate === undefined ? undefined : snapshotState(strategy, candidate)
          if (value !== undefined) strategy.parseState(structuredClone(value))
          const chunk: Chunk<A, S> = { ...(id === undefined ? {} : { id }), rows: validatedRows(operation, streamId, rows) }
          if (committed || value !== undefined) {
            chunk[readerCheckpoint] = {
              value,
              ...(partitioned && value !== undefined && { assertPublishable }),
              ...(partitioned && operation !== 'commit' && { partitionOperation: operation }),
              ...(committed && { committed: () => { Effect.runSync(Deferred.succeed(committed, undefined)) } }),
            }
          }
          emitting = true
          return chunk
        },
        catch: (cause) => {
          const error = cause instanceof PublicationError ? cause : new PublicationError(operation, 'invalid_state', 'Invalid Sync checkpoint state.')
          if (partitioned) rejected ??= error
          return error
        },
      }),
      (chunk) => Effect.gen(function* () {
        const pulled = yield* Deferred.make<void>()
        yield* Queue.offer(queue, { chunk, pulled })
        yield* Deferred.await(pulled)
        if (committed) yield* Deferred.await(committed)
      }),
      () => Effect.sync(() => { emitting = false }),
    )
  })
  const program = Effect.suspend(() => provide(read({
    streamId, logger, selection, state, cutoff, signal,
    emit: (rows, options) => publish('emit', rows, options),
    checkpoint: (state) => publish('checkpoint', [], { state }),
  }, (rows, options) => publish('commit', rows, options)), requests))
  const scope = Scope.makeUnsafe()
  let finished: Promise<Exit.Exit<void, unknown>> | undefined
  let bodyExit: Exit.Exit<void, unknown> | undefined
  let cleanup: Promise<Error | undefined> | undefined

  function shutdown() {
    if (!cleanup) {
      const warn = (error: Error) => isolateLogger(logger).warn(error.message, { streamId })
      cleanup = closeAfterUnwind(scope, finished ?? Promise.resolve(Exit.interrupt()), warn).then((error) => {
        closed.abort()
        if (error) warn(error)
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
            const cause = next.exit.cause
            // Squashing a mixed cause prefers a typed failure, which can expose a raw client error.
            const die = cause.reasons.filter(Cause.isDieReason).at(-1)
            if (die) throw readerFailure(die.defect) ?? new Error('The native Sync reader died without an error.')
            if (Cause.hasInterrupts(cause)) throw new Error('The native Sync reader was interrupted.')
            throw Context.getOrUndefined(Cause.annotations(cause), requestDiagnostic) ?? readerFailure(Cause.squash(cause)) ?? new Error('The native Sync reader failed without an error.')
          }
          // A caught publication failure cannot turn into a successful selection or strategy completion.
          assertPublishable()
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

function validatedRows<A extends Row>(operation: Operation, streamId: string, rows: readonly A[]) {
  try {
    return snapshotNativeRows(rows)
  } catch (error) {
    throw new PublicationError(operation, 'invalid_rows', `Stream "${streamId}" could not snapshot its rows: ${describeError(error)}`)
  }
}

async function closeAfterUnwind(
  scope: Scope.Closeable,
  finished: Promise<Exit.Exit<unknown, unknown>>,
  onLateFailure: (error: Error) => void,
): Promise<Error | undefined> {
  // Leave the ordered cleanup running after the grace so a body that finally
  // unwinds still releases its scope, with its resources open until then.
  const closing = finished
    .then((exit) => Effect.runPromiseExit(Scope.close(scope, exit)))
    .then((result) => {
      if (Exit.isSuccess(result)) return undefined
      const cause = readerFailure(Cause.squash(result.cause))
      return new Error(`Native Sync reader cleanup failed: ${describeError(cause)}`, { cause })
    })
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  void closing.then((error) => {
    if (timedOut && error) onLateFailure(error)
  })
  const timeout = new Promise<Error>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve(new Error('Native Sync reader cleanup timed out.'))
    }, READER_SHUTDOWN_GRACE_MS)
  })
  return Promise.race([closing, timeout]).finally(() => clearTimeout(timer))
}
