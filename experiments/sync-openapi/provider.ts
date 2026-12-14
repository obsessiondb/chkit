import { Data, Effect, Schema } from 'effect'

export const base = 'https://fixture.invalid'
export class ProviderError extends Data.TaggedError('ProviderError')<{
  reason: 'response' | 'envelope' | 'path'
}> {}

const isPage = Schema.is(Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String })),
  next: Schema.optional(Schema.NullOr(Schema.String)),
}))

export function checked<E, R>(request: Effect.Effect<unknown, E, R>) {
  return request.pipe(
    Effect.mapError(() => new ProviderError({ reason: 'response' })),
    Effect.flatMap(page),
  )
}

export function page(value: unknown) {
  if (!isPage(value)) return Effect.fail(new ProviderError({ reason: 'response' }))
  if ('error' in value) return Effect.fail(new ProviderError({ reason: 'envelope' }))
  return Effect.succeed(value)
}
