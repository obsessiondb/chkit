import { Context, Effect, Scope } from 'effect'
import { HttpClient, type HttpClientError } from 'effect/http'

import { Sync, type EffectReadContext, type EffectPartitionReadContext, type PublicationError, type RequestError, type Requests } from '../src/effect.js'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
function assertType<T extends true>(): T | undefined {
  return undefined
}

class Auth extends Context.Service<Auth, string>()('Auth') {}
class ProviderError {
  readonly _tag = 'ProviderError'
}

const call = async () => 'items'
const minimal = Sync.request('items.list', { replay: 'safe' }, call)
const mapped = Sync.request('items.list', { replay: 'safe', mapError: () => new ProviderError() }, call)
const classify = (cause: unknown) => ({ error: new ProviderError(), classification: Sync.classifyFailure(cause) })
const custom = Sync.request('items.list', { replay: 'never', classify }, call)
const fetch = Sync.fetch('https://example.test', undefined, { replay: 'safe' })
assertType<Equal<typeof minimal, Effect.Effect<string, RequestError, Requests>>>()
assertType<Equal<typeof mapped, Effect.Effect<string, ProviderError, Requests>>>()
assertType<Equal<typeof custom, typeof mapped>>()
assertType<Equal<unknown extends Effect.Error<typeof fetch> ? true : false, false>>()

const attempt = Effect.gen(function* () {
  const token = yield* Auth
  yield* Scope.Scope
  if (!token) return yield* Effect.fail(new ProviderError())
  const response = yield* HttpClient.get('https://example.test', { headers: { authorization: token } })
  return yield* response.text
})
const normal = Sync.requestEffect('items.list', { replay: 'safe' }, attempt)
const manual = Sync.requestEffect('items.list', {
  replay: 'safe', status: 'manual',
  classify(error, facts) {
    assertType<Equal<typeof error, ProviderError | HttpClientError.HttpClientError>>()
    return facts.status === 403 ? { kind: 'rate_limited' } : facts.classification
  },
}, attempt)
assertType<Equal<typeof normal, Effect.Effect<string, ProviderError | RequestError, Auth | Requests>>>()
assertType<Equal<typeof manual, Effect.Effect<string, ProviderError | HttpClientError.HttpClientError, Auth | Requests>>>()

type Item = { id: string }
declare const reader: EffectReadContext<Item, undefined, number>
declare const partition: EffectPartitionReadContext<Item, undefined, number, 'one'>
const program = Effect.gen(function* () {
  const id = yield* mapped
  yield* reader.emit([{ id }])
  yield* reader.checkpoint(1)
  yield* partition.emit([{ id }])
  yield* partition.emit([{ id }], { id })
  yield* reader.emit([{ id }], { id, state: 1 })
  yield* partition.checkpoint(1)
  yield* partition.commit([{ id }], { id, state: 1 })
})
assertType<Equal<typeof program, Effect.Effect<void, ProviderError | PublicationError, Requests>>>()

// @ts-expect-error replay is required for Promise requests
Sync.request('items.list', {}, call)
// @ts-expect-error replay is required for Effect requests
Sync.requestEffect('items.list', {}, attempt)
// @ts-expect-error classification and mapping cannot compete
Sync.request('items.list', { replay: 'safe', classify, mapError: String }, call)
// @ts-expect-error Auth still has to be supplied
const unprovided: Effect.Effect<string, ProviderError | RequestError, Requests> = normal
// @ts-expect-error cannot discard publication failures
const missing: Effect.Effect<void, ProviderError, Requests> = program
// @ts-expect-error partition state is numeric
partition.commit([], { id: 'page', state: '1' })
const interval = { id: 'page', state: 1 }
partition.commit([], interval)
// @ts-expect-error a stored commit options object cannot advance state through emit
partition.emit([], interval)
const previous = { id: 'page', state: undefined }
// @ts-expect-error even an undefined state field is forbidden
partition.emit([], previous)
// @ts-expect-error supplying options requires a stable string id
partition.emit([], {})
// @ts-expect-error partition emit accepts no state
partition.emit([], { id: 'page', state: 1 })
// @ts-expect-error a checkpoint requires the stream's state type
partition.checkpoint('1')
declare const stateless: EffectPartitionReadContext<Item, undefined, undefined, 'one'>
// @ts-expect-error a stateless reader cannot create a checkpoint
stateless.checkpoint(undefined)
