import { expect, test } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Cause, Context, Effect, Exit, Layer, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { z } from 'zod'

import { Sync } from './effect.js'
import { openEffectServices } from './effect-services.js'
import { runIngestion } from './executor.js'
import { namespaceForPartition } from './partitions.js'
import { selectStreams } from './registry.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'

class SharedConnection extends Context.Service<SharedConnection, { use(label: string): void }>()('test/SharedConnection') {}

test('a pipeline layer outlives a cancelled partition until its uncooperative reader and finalizer exit', async () => {
  const active = Promise.withResolvers<void>()
  const unblock = Promise.withResolvers<void>()
  const fastFinished = Promise.withResolvers<void>()
  const layerReleased = Promise.withResolvers<void>()
  const controller = new AbortController()
  const lifecycle: string[] = []
  const usesWhileOpen: Array<[string, boolean]> = []
  let opened = false
  const layer = Layer.effect(SharedConnection, Effect.acquireRelease(
    Effect.sync(() => {
      lifecycle.push('layer acquired')
      opened = true
      return { use: (label: string) => { usesWhileOpen.push([label, opened]); lifecycle.push(label) } }
    }),
    () => Effect.sync(() => {
      opened = false
      lifecycle.push('layer released')
      layerReleased.resolve()
    }),
  ))
  const streamId = 'shared'
  const pipeline = Sync.definePipeline({
    id: 'layer-test',
    layer,
    maxStreams: 2,
    streams: ({ definePartitionedStream }) => [definePartitionedStream({
      id: streamId,
      destination: rawTable({ database: 'test', name: 'messages' }),
      partitions: { keys: ['slow', 'fast'], maxKeys: 2 },
      read: ({ partitionKey, commit }) => Effect.gen(function* () {
        const connection = yield* SharedConnection
        if (partitionKey === 'fast') {
          connection.use('fast read')
          yield* commit([{ id: 'fast', raw: {} }], { id: 'page-1', state: undefined })
          return
        }
        yield* Effect.acquireRelease(
          Effect.void,
          () => Effect.sync(() => connection.use('slow reader finalizer')),
        )
        yield* Effect.uninterruptible(Effect.promise(async () => {
          active.resolve()
          await unblock.promise
          connection.use('slow read after report')
        }))
      }),
    })],
  })

  const journal = createMemoryJournal()
  const fastNamespace = namespaceForPartition(streamId, 'fast')
  const result = runIngestion({
    selected: selectStreams([pipeline], []), backfill: undefined,
  }, {
    destination: createMemoryDestination(), signal: controller.signal, maxDurationMs: 10_000,
    journal: {
      ...journal,
      async append(events) {
        await journal.append(events)
        if (events.some((event) => event.namespaceId === fastNamespace && event.eventKind === 'work_finished')) {
          fastFinished.resolve()
        }
      },
    },
  })
  try {
    await Promise.all([active.promise, fastFinished.promise])
    controller.abort()
    const reported = await result
    expect(reported.streams.find(({ partitionKey }) => partitionKey === 'slow')).toMatchObject({ outcome: 'cancelled', rows: 0 })
    expect(reported.streams.find(({ partitionKey }) => partitionKey === 'fast')).toMatchObject({ outcome: 'succeeded', rows: 1 })
    expect(lifecycle).toEqual(['layer acquired', 'fast read'])
    expect(opened).toBe(true)
  } finally {
    controller.abort()
    unblock.resolve()
  }

  await layerReleased.promise
  expect(usesWhileOpen).toEqual([
    ['fast read', true], ['slow read after report', true], ['slow reader finalizer', true],
  ])
  expect(lifecycle).toEqual([
    'layer acquired', 'fast read', 'slow read after report', 'slow reader finalizer', 'layer released',
  ])
}, 20_000)

test.each([
  ['http', 'Sync request failed (HTTP 404).'],
  ['schema', 'The native Sync reader failed schema validation.'],
  ['programmer', 'service release failed'],
] as const)('shared service release protects provider data and preserves %s diagnostics', async (mode, message) => {
  const release = Effect.gen(function* () {
    if (mode === 'http') {
      const client = HttpClient.filterStatusOk(HttpClient.make(request =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response('private-body', { status: 404 })))))
      yield* client.get('https://private.example.test/items?key=private-key').pipe(Effect.orDie)
    } else if (mode === 'schema') {
      yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Number))({
        'private@example.test': 'private-invalid',
      }).pipe(Effect.orDie)
    } else yield* Effect.die(new Error('service release failed'))
  })
  const layer = Layer.effect(SharedConnection, Effect.acquireRelease(
    Effect.succeed({ use() {} }), () => release,
  ))
  const services = openEffectServices(Symbol(), layer, new AbortController().signal)
  await Effect.runPromise(Effect.scoped(services.value.acquire))
  await expect(services.close()).rejects.toMatchObject({ message })
})

test('client config is parsed on the first read and the client is shared only within a run', async () => {
  const parsed: string[] = []
  const accountId = z.string().refine(async value => {
    parsed.push(value)
    return value.length > 0
  }).transform(Number)
  const schema = z.object({ account: accountId })
  const Accounts = Sync.client('test/Accounts', schema, ({ account }) => ({ account }))
  const seen: Array<typeof Accounts.Service> = []
  const select = (account: string) => selectStreams([Sync.definePipeline({
    id: 'accounts',
    layer: Accounts.layer({ account }),
    streams: ({ defineStream }) => ['users', 'orders'].map(id => defineStream({
      id,
      destination: rawTable({ database: 'test', name: id }),
      read: () => Effect.gen(function* () {
        const client = yield* Accounts
        expect(yield* Accounts.use(Effect.succeed)).toBe(client)
        seen.push(client)
      }),
    })),
  })], [])
  const first = select('1')
  const second = select('2')
  expect(parsed).toEqual([])
  for (const selected of [first, second, first]) {
    const result = await runIngestion({ selected, backfill: undefined }, {
      destination: createMemoryDestination(), journal: createMemoryJournal(),
    })
    expect(result.ok).toBe(true)
  }
  expect(parsed).toEqual(['1', '2', '1'])
  expect(seen.map(client => client.account)).toEqual([1, 1, 2, 2, 1, 1])
  expect(new Set(seen).size).toBe(3)
})

test.each([
  ['sync', z.string().min(32, 'Set a valid token.')],
  ['async', z.string().refine(async value => value.length >= 32, 'Set a valid token.')],
] as const)('invalid client config fails %s validation before construction without reporting input values', async (_, token) => {
  const schema = z.object({ token })
  const Client = Sync.client('test/Client', schema, () => { throw new Error('unexpected construction') })
  const layer = Client.layer({ token: 'private-input' })
  const pipeline = Sync.definePipeline({
    id: 'invalid', layer,
    streams: ({ defineStream }) => [defineStream({
      id: 'users', destination: rawTable({ database: 'test', name: 'users' }),
      read: () => Effect.die('unexpected read'),
    })],
  })
  const journal = createMemoryJournal()
  const result = await runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, {
    destination: createMemoryDestination(), journal,
  })
  expect(result.streams[0]).toMatchObject({ outcome: 'failed', error: expect.stringContaining('Set a valid token.') })
  expect(JSON.stringify([pipeline, result, journal.events])).not.toContain('private-input')
  const error = await Effect.runPromise(Effect.flip(Effect.provide(Client, layer)))
  expect(error).toBeInstanceOf(z.ZodError)
})

test('cancelling during async validation prevents client construction and reading', async () => {
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<boolean>()
  const controller = new AbortController()
  const calls: string[] = []
  const schema = z.string().refine(() => {
    started.resolve()
    return finish.promise
  })
  const Client = Sync.client('test/Cancelled', schema, () => {
    calls.push('create')
    return { read: Effect.sync(() => { calls.push('read') }) }
  })
  const pipeline = Sync.definePipeline({
    id: 'cancel', layer: Client.layer('fixture'),
    streams: ({ defineStream }) => [defineStream({
      id: 'users', destination: rawTable({ database: 'test', name: 'users' }),
      read: () => Client.use(client => client.read),
    })],
  })
  const running = runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, {
    destination: createMemoryDestination(), journal: createMemoryJournal(), signal: controller.signal,
  })
  await started.promise
  controller.abort()
  finish.resolve(true)
  expect((await running).streams[0]?.outcome).toBe('cancelled')
  expect(calls).toEqual([])
})

test('a thrown client factory error stays a defect', async () => {
  const defect = new TypeError('Broken factory')
  const Client = Sync.client('test/Broken', z.string(), () => { throw defect })
  const exit = await Effect.runPromiseExit(Effect.provide(Client, Client.layer('fixture')))
  if (Exit.isSuccess(exit)) throw new Error('Expected a factory defect')
  expect(Cause.hasDies(exit.cause)).toBe(true)
  expect(Cause.squash(exit.cause)).toBe(defect)
})
