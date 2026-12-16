import { expect, expectTypeOf, test } from 'bun:test'
import { Context, Effect } from 'effect'

import { type PaginationError, Sync } from './effect.js'

test('pulls empty and terminal pages sequentially and tracks empty strings as cursors', async () => {
  const order: string[] = []
  const loop = Sync.forEachPage(
    (cursor) => Effect.sync(() => {
      order.push(`request:${cursor}`)
      if (cursor === undefined) return { items: [], next: '', index: 1 }
      if (cursor === '') return { items: [{ id: 'a' }], next: 'b', index: 2 }
      return { items: [], next: null, index: 3 }
    }),
    ({ items, index }) => Effect.gen(function* () {
      yield* Effect.yieldNow
      order.push(`page:${index}:${items.map((item) => item.id).join()}`)
    }),
  )
  await Effect.runPromise(loop)
  expect(order).toEqual(['request:undefined', 'page:1:', 'request:', 'page:2:a', 'request:b', 'page:3:'])
})

test('refuses a cycle before exposing the offending page, without disclosing the continuation', async () => {
  const consumed: string[] = []
  const read = Sync.forEachPage(
    (cursor) => Effect.succeed({ items: [], next: cursor === 'opaque' ? 'other' : 'opaque' }),
    (page) => Effect.sync(() => { consumed.push(page.next) }),
  )
  const failure = await Effect.runPromise(Effect.flip(read))
  expect(failure).toMatchObject({ _tag: 'PaginationError', reason: 'repeatedCursor' })
  expect(failure.message).not.toContain('opaque')
  expect(consumed).toEqual(['opaque', 'other'])
})

test.each(['null', '{}', '{"items":[],"next":false}'])('rejects malformed pages before consume (%s)', async (input) => {
  const read = Sync.forEachPage(
    () => Effect.succeed(JSON.parse(input)),
    () => Effect.die('invalid page reached consumer'),
  )
  expect(await Effect.runPromise(Effect.flip(read))).toMatchObject({ _tag: 'PaginationError', reason: 'invalidPage' })
})

test('preserves both callbacks’ requirements and errors and stops on the first failed publication', async () => {
  const Source = Context.Service<{ fetch: () => Effect.Effect<{ items: string[]; next: string }, 'source'> }>('Source')
  const Sink = Context.Service<{ write: (rows: string[]) => Effect.Effect<void, 'sink'> }>('Sink')
  let calls = 0
  const loop = Sync.forEachPage(
    () => Effect.flatMap(Source, (client) => client.fetch()),
    ({ items }) => Effect.flatMap(Sink, (sink) => sink.write(items)),
  )
  expectTypeOf<Effect.Error<typeof loop>>().toEqualTypeOf<'source' | 'sink' | PaginationError>()
  expectTypeOf<Effect.Services<typeof loop>>().toEqualTypeOf<typeof Source.Identifier | typeof Sink.Identifier>()
  const failure = await Effect.runPromise(loop.pipe(
    Effect.provideService(Source, { fetch: () => Effect.succeed({ items: [], next: String(++calls) }) }),
    Effect.provideService(Sink, { write: () => Effect.fail('sink') }),
    Effect.flip,
  ))
  expect(failure).toBe('sink')
  expect(calls).toBe(1)
})
