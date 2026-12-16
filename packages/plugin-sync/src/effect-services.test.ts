import { expect, test } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Context, Effect, Layer, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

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
