import { Cause, Effect, Exit, Layer, Scope, type Context } from 'effect'

import { readerFailure } from './effect-request.js'
import { READER_SHUTDOWN_GRACE_MS } from './reader-lifecycle.js'

export interface EffectPipelineServices<R> {
  owner: symbol
  acquire: Effect.Effect<Context.Context<R>, unknown, Scope.Scope>
}

export function openEffectServices<R, E>(owner: symbol, layer: Layer.Layer<R, E>, signal: AbortSignal) {
  const scope = Scope.makeUnsafe()
  let context: Promise<Exit.Exit<Context.Context<R>, E>> | undefined
  let readers = 0
  let closed = false
  let finalizing: Promise<void> | undefined

  const value: EffectPipelineServices<R> = {
    owner,
    acquire: Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      readers += 1
      yield* Effect.addFinalizer(() => Effect.sync(() => {
        readers -= 1
        void finalizeIfUnused()
      }))
      context ??= Effect.runPromiseExit(Layer.buildWithScope(layer, scope), { signal })
      const initialized = context
      const exit = yield* restore(Effect.promise(() => initialized))
      return yield* exit
    })),
  }

  async function close() {
    closed = true
    const closing = finalizeIfUnused()
    if (!closing) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        closing,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Sync pipeline services did not close within the shutdown grace.')), READER_SHUTDOWN_GRACE_MS)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  function finalizeIfUnused() {
    if (!closed || readers !== 0) return
    finalizing ??= (async () => {
      const exit: Exit.Exit<unknown, unknown> = context ? await context : Exit.void
      const result = await Effect.runPromiseExit(Scope.close(scope, exit))
      if (Exit.isFailure(result)) throw readerFailure(Cause.squash(result.cause))
    })()
    void finalizing.catch(() => undefined)
    return finalizing
  }

  return { value, close }
}
