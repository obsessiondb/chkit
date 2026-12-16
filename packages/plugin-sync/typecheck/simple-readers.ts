import { expectTypeOf } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Context, Effect, Layer, Schema, type Scope } from 'effect'
import { type HttpClient, HttpClientRequest } from 'effect/http'

import { Sync, type EffectReadContext, type RequestError, type JsonShapeError, type PaginationError, type PublicationError, type Requests } from '../src/effect.js'
import { rawRows, type RawRow } from '../src/index.js'

const Source = Context.Service<{ load: Effect.Effect<void> }>('Source')
const layer = Layer.succeed(Source, { load: Effect.void })
const destination = rawTable({ database: 'test', name: 'raw' })
const read = () => Effect.flatMap(Source, (source) => source.load)
const stream = Sync.defineStream({ id: 'simple', destination, read: () => Effect.void })

Sync.definePipeline({ id: 'plain', streams: [stream] })
Sync.definePipeline({
  id: 'shared', layer,
  streams: ({ defineStream }) => [defineStream({ id: 'service', destination, read })],
})

// @ts-expect-error A standalone stream cannot require pipeline services.
Sync.defineStream({ id: 'missing', destination, read })
// @ts-expect-error A layer requires a callback with pipeline-bound authors.
Sync.definePipeline({ id: 'mixed', layer, streams: [stream] })
// @ts-expect-error A callback requires a layer.
Sync.definePipeline({ id: 'missing', streams: () => [stream] })

const Page = Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String })) })
const request = HttpClientRequest.get('https://fixture.invalid/issues')
const direct = Sync.json('issues.list', { replay: 'safe', schema: Page }, request)
const options = { replay: 'safe', schema: Page } as const
declare const generated: Effect.Effect<{ items: { id: number }[] }, 'client', HttpClient.HttpClient | Scope.Scope | typeof Source.Identifier>
declare const reader: EffectReadContext<RawRow, undefined, undefined>

const operation = Sync.json('issues.list', options, generated)
const loop = Sync.forEachPage(
  (cursor) => cursor === undefined ? operation : direct,
  ({ items }) => reader.emit(rawRows(items, (item) => item.id)),
)
expectTypeOf<Effect.Success<typeof operation>>().toEqualTypeOf<typeof Page.Type>()
expectTypeOf<Effect.Error<typeof direct>>().toEqualTypeOf<RequestError | JsonShapeError>()
expectTypeOf<Effect.Error<typeof loop>>().toEqualTypeOf<'client' | RequestError | JsonShapeError | PaginationError | PublicationError>()
expectTypeOf<Effect.Services<typeof loop>>().toEqualTypeOf<Requests | typeof Source.Identifier>()

// @ts-expect-error JSON guards check the original representation, without transformations.
Sync.json('date.read', { replay: 'safe', schema: Schema.DateFromString }, request)
// @ts-expect-error A nested transform also changes the decoded representation.
Sync.json('date.read', { replay: 'safe', schema: Schema.Struct({ date: Schema.DateFromString }) }, request)
// @ts-expect-error A GET still needs an explicit replay decision.
Sync.json('issues.list', { schema: Page }, request)
// @ts-expect-error A JSON operation always filters HTTP status.
Sync.json('issues.list', { ...options, status: 'manual' }, request)

class Origin extends Context.Service<Origin, string>()('demo/Origin') {}
const base = 'https://fixture.invalid'
const originLayer = Layer.succeed(Origin, base)
Sync.definePipeline({ id: 'named', layer: originLayer, streams: _author => [] })
Sync.definePipeline({ id: 'inline', layer: Layer.succeed(Origin, base), streams: _author => [] })
Sync.definePipeline<Origin, never>({ id: 'explicit', layer: originLayer, streams: () => [] })
Sync.definePipeline({
  id: 'inline', layer: Layer.succeed(Origin, base),
  streams: author => [
    author.defineStream({
      id: 'inline', destination,
      read: ({ emit }) => Effect.gen(function* () {
        const origin = yield* Origin
        yield* emit([{ id: origin, raw: {} }])
      }),
    }),
    // @ts-expect-error Origin cannot supply Source.
    author.defineStream({ id: 'missing', destination, read }),
  ],
})

const needsSource = Layer.effect(Origin, Effect.as(Source, base))
// @ts-expect-error The pipeline has no way to provide inputs to the layer.
Sync.definePipeline({ id: 'unprovided', layer: needsSource, streams: () => [] })
