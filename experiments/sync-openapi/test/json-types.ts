import { expectTypeOf } from 'bun:test'
import { type RawRow, rawRows, rawTable } from '@chkit/plugin-sync'
import {
  type EffectReadContext, type JsonShapeError, type PaginationError, type PublicationError,
  type RequestError, type Requests, Sync,
} from '@chkit/plugin-sync/effect'
import { Context, Effect, Layer, Schema } from 'effect'
import type { ClientError, ListIssues429 } from '../generated/types.js'
import { direct, generated, list, listDirect, schema } from '../json.js'
import { base } from '../provider.js'

type DirectFailure = RequestError | JsonShapeError
type GeneratedFailure = DirectFailure | ClientError<'ListIssues429', ListIssues429>
declare const reader: EffectReadContext<RawRow, undefined, undefined>
const read = Sync.forEachPage(list, ({ items }) => reader.emit(rawRows(items, item => item.id)))
expectTypeOf(listDirect()).toEqualTypeOf<Effect.Effect<typeof schema.Type, DirectFailure, Requests>>()
expectTypeOf(list()).toEqualTypeOf<Effect.Effect<typeof schema.Type, GeneratedFailure, Requests>>()
expectTypeOf(read).toEqualTypeOf<Effect.Effect<void, GeneratedFailure | PaginationError | PublicationError, Requests>>()

// @ts-expect-error generated response declarations cannot widen the guard
list().pipe(Effect.map(page => page.items[0]?.providerExtension))
// @ts-expect-error publication failure remains possible after a successful HTTP response
const _withoutPublication: Effect.Effect<void, GeneratedFailure | PaginationError, Requests> = read
// @ts-expect-error transformed data cannot be substituted for the wire value
Sync.json('issues.list', { replay: 'safe', schema: Schema.Struct({ date: Schema.DateFromString }) }, generated())
// @ts-expect-error no automatic replay policy for GETs
Sync.json('issues.list', { schema }, direct())
// @ts-expect-error generated clients cannot bypass the default status filter with Sync.json
Sync.json('issues.list', { replay: 'safe', schema, status: 'manual' }, generated())

class Origin extends Context.Service<Origin, string>()('demo/Origin') {}
class Missing extends Context.Service<Missing, number>()('demo/Missing') {}
const destination = rawTable({ database: 'demo', name: 'issues' })
const needsMissing = () => Effect.asVoid(Missing)
Sync.definePipeline({
  id: 'inline', layer: Layer.succeed(Origin, base),
  streams: author => [
    author.defineStream({ id: 'ok', destination, read: () => Effect.asVoid(Origin) }),
    // @ts-expect-error the inline layer does not supply Missing
    author.defineStream({ id: 'wrong', destination, read: needsMissing }),
  ],
})
// @ts-expect-error no implicit services in a standalone stream
Sync.defineStream({ id: 'wrong', destination, read: needsMissing })
// @ts-expect-error an input to the layer itself is not provided
Sync.definePipeline({ id: 'wrong', layer: Layer.effect(Origin, Effect.as(Missing, base)), streams: () => [] })
