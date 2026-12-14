import type { RawRow } from '@chkit/plugin-sync'
import {
  type EffectPartitionReadContext, type EffectReadContext, type PublicationError,
  type RequestError, type Requests, Sync,
} from '@chkit/plugin-sync/effect'
import { Effect } from 'effect'
import { HttpClient } from 'effect/http'
import { type charge, list } from '../operation.js'
import type { ProviderError } from '../provider.js'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
declare function exact<T extends true>(): T
declare const reader: EffectReadContext<RawRow, undefined, number>
declare const partition: EffectPartitionReadContext<RawRow, undefined, number, 'one'>

const generated = list()
const write = Effect.gen(function* () {
  const { items } = yield* generated
  const rows = items.map(item => ({ id: item.id, raw: item }))
  yield* reader.emit(rows)
  yield* reader.checkpoint(1)
  yield* partition.commit(rows, { id: 'page', state: 1 })
})
exact<Equal<Effect.Error<typeof generated>, ProviderError | RequestError>>()
exact<Equal<Effect.Error<ReturnType<typeof charge>>, ProviderError | RequestError>>()
exact<Equal<typeof write, Effect.Effect<void, ProviderError | RequestError | PublicationError, Requests>>>()
exact<Equal<Effect.Error<ReturnType<typeof reader.emit>>, PublicationError>>()
exact<Equal<Effect.Error<ReturnType<typeof reader.checkpoint>>, PublicationError>>()
exact<Equal<Effect.Error<ReturnType<typeof partition.commit>>, PublicationError>>()

// @ts-expect-error each call needs a replay policy
Sync.requestEffect('paid.read', {}, HttpClient.get('/paid'))
// @ts-expect-error publishing can fail independently of the HTTP operation
const _incomplete: Effect.Effect<void, ProviderError | RequestError, Requests> = write
// @ts-expect-error the guard promises identity fields only
const _projection = generated.pipe(Effect.map(page => page.items[0]?.title))
