import { expectTypeOf } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Context, Effect, Layer, Schema, type Scope } from 'effect'
import { type HttpClient, HttpClientRequest } from 'effect/http'
import { z } from 'zod'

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
declare const reader: EffectReadContext<RawRow>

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

declare const incremental: EffectReadContext<RawRow, { from: Date }, number>
expectTypeOf(incremental.selection.from).toEqualTypeOf<Date>()
expectTypeOf(incremental.state).toEqualTypeOf<number | undefined>()
// @ts-expect-error A numeric cursor cannot be advanced with a string.
incremental.checkpoint('1')
expectTypeOf(reader.selection).toEqualTypeOf<undefined>()
expectTypeOf(reader.state).toEqualTypeOf<undefined>()
// @ts-expect-error Full reads cannot publish a cursor.
reader.emit([], { state: 1 })

const config = z.object({ size: z.string().transform(Number).default(10) })
const Client = Sync.client('test/Client', config, ({ size }) => {
  expectTypeOf(size).toEqualTypeOf<number>()
  return { size }
})
const configured = Client.layer({})
expectTypeOf<Layer.Error<typeof configured>>().toEqualTypeOf<z.ZodError<{ size: number }>>()
// @ts-expect-error The layer takes input before transformation.
Client.layer({ size: 10 })
const readClient = (context: EffectReadContext<RawRow>) => Client.use(({ size }) =>
  context.emit([{ id: String(size), raw: {} }]))
Effect.provideService(readClient(reader), Client, { size: 1 })
// @ts-expect-error A standalone stream cannot require Client.
Sync.defineStream({ id: 'missing', destination, read: readClient })
const Other = Sync.client('test/Other', config, ({ size }) => ({ size }))
const Extended = Sync.client('test/Client', config, ({ size }) => ({ size, extra: true }))
Sync.definePipeline({
  id: 'client', layer: Client.layer({ size: '5' }),
  streams: ({ defineStream }) => [
    defineStream({ id: 'client', destination, read: readClient }),
    // @ts-expect-error The same client shape with another key is a different service.
    defineStream({ id: 'other', destination, read: () => Other.use(() => Effect.void) }),
    // @ts-expect-error The same key cannot provide a client with extra methods or fields.
    defineStream({ id: 'extended', destination, read: () => Extended.use(() => Effect.void) }),
  ],
})
