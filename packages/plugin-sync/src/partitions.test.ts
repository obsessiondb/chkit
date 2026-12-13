import { expect, test } from 'bun:test'
import { Effect } from 'effect'

import { rawTable } from './destination.js'
import { Sync } from './effect.js'
import { runIngestion } from './executor.js'
import { namespaceForPartition, resolvePartitions } from './partitions.js'
import { definePipeline, defineStream, selectStreams } from './registry.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'

const destination = rawTable({ database: 'test', name: 'messages' })

test('partition namespaces have stable typed tuple and backfill identities', () => {
  const scheduled = namespaceForPartition('gmail.mail', 'support')
  const historical = namespaceForPartition('gmail.mail', 'support', { id: 'december' })
  expect(scheduled).toBe('@partition:v1:57ab23f7b4a89b1d9c33d0b986d70d86dbe7e09a419f3708de03d0e24bd06a66:e3475a57b8accb08fed1fd1d97617437a6ef0738eec38f7743823c570eed5bd8:ca9db7a956f6db821ae0afa4df11c63cd51aaf13545dc6949806695ce0cb1f98')
  expect(historical).toBe('@partition:v1:57ab23f7b4a89b1d9c33d0b986d70d86dbe7e09a419f3708de03d0e24bd06a66:0427e0d3ea264b52297ea58807ef70df0d2a45fe92d15841c4d04bca7fb44748:783472f98fa930ebfd7dc4a1a8253e1d8437cf49c1e4f6bfd4fbe0b61932e720')
  expect(namespaceForPartition('gmail:mail', 'support')).not.toBe(scheduled)
  expect(namespaceForPartition('gmail.mail', 'Support')).not.toBe(scheduled)
  expect(namespaceForPartition('gmail', 'mail:support')).not.toBe(namespaceForPartition('gmail:mail', 'support'))
})

test.each([
  [['a', 'a'], 2, 'duplicate'],
  [['a', 'A'], 2, 'case-colliding'],
  [['unsafe/key'], 2, 'non-secret alias'],
  [['a', 'b'], 1, 'at most 1'],
] as const)('invalid dynamic partition inventory %j fails only its logical stream', async (keys, maxKeys, diagnostic) => {
  const journal = createMemoryJournal()
  const sink = createMemoryDestination()
  const partitioned = Sync.definePartitionedStream({
    id: 'gmail.mail',
    destination,
    partitions: { keys: () => keys, maxKeys },
    read: () => Effect.die('invalid inventory must never run a reader'),
  })
  const legacy = defineStream({
    id: 'legacy', destination,
    async *read() { yield { rows: [{ id: 'legacy', raw: {} }] } },
  })
  const selected = selectStreams([
    definePipeline({ id: 'legacy-pipeline', streams: [legacy] }),
    definePipeline({ id: 'gmail-pipeline', streams: [partitioned] }),
  ], [])
  const request = { selected, backfill: undefined }
  const env = { journal, destination: sink }
  await expect(runIngestion({ ...request, partitionKeys: ['a'] }, env)).rejects.toThrow(diagnostic)
  expect(journal.events).toEqual([])
  expect(sink.tokens).toEqual([])

  const result = await runIngestion(request, env)
  expect(result.ok).toBe(false)
  expect(result.streams).toMatchObject([
    { streamId: legacy.id, outcome: 'succeeded', rows: 1 },
    { streamId: partitioned.id, namespaceId: partitioned.id, outcome: 'failed', rows: 0, error: expect.stringContaining(diagnostic) },
  ])
  expect(journal.events.every(({ namespaceId }) => namespaceId === legacy.id || namespaceId.startsWith('@run:'))).toBe(true)
  expect([...sink.tables.values()].flat().map(({ id }) => id)).toEqual(['legacy'])
})

test('invalid static partition keys fail at definition time', () => {
  expect(() => Sync.definePartitionedStream({
    id: 'gmail.mail', destination, partitions: { keys: ['a', 'A'], maxKeys: 2 }, read: () => Effect.void,
  })).toThrow('case-colliding')
})

test('least recently attempted keys get priority after a bounded run, including failed keys', async () => {
  const keys = ['billing', 'sales', 'support', 'returns', 'finance', 'orders'] as const
  const journal = createMemoryJournal()
  const sink = createMemoryDestination()
  const began: string[] = []
  let timedOutKey: string | undefined
  let calls = 0
  const stream = Sync.definePartitionedStream({
    id: 'mail.inbox',
    destination,
    partitions: { keys: () => keys, maxKeys: 6 },
    read: ({ partitionKey, commit }) => Effect.gen(function* () {
      calls += 1
      if (calls === 4) {
        timedOutKey = partitionKey
        yield* Effect.never
      }
      began.push(partitionKey)
      if (calls === 1) return yield* Effect.fail(new Error('first key fails'))
      yield* commit([{ id: partitionKey, raw: {} }], { id: 'page', state: undefined })
    }),
  })
  const selected = selectStreams([definePipeline({ id: 'mail', maxStreams: 1, streams: [stream] })], [])
  const run = () => runIngestion({ selected, backfill: undefined }, { journal, destination: sink, maxDurationMs: 300 })
  const first = await run()
  expect(began).toHaveLength(3)
  expect(first.streams.filter(({ outcome }) => outcome === 'failed')).toHaveLength(1)
  expect(first.streams.filter(({ outcome }) => outcome === 'budget_exhausted')).toHaveLength(3)
  const previouslyAttempted = new Set(began)
  began.length = 0
  const second = await run()
  expect(second.ok).toBe(true)
  expect(new Set(began.slice(0, 2))).toEqual(new Set(keys.filter((key) => !previouslyAttempted.has(key) && key !== timedOutKey)))
  expect(new Set(began)).toEqual(new Set(keys))
})

test('a request for an explicit historical partition does not discover its current inventory', async () => {
  const stream = Sync.definePartitionedStream({
    id: 'mail.inbox',
    destination,
    partitions: { keys: () => { throw new Error('inventory unavailable') }, maxKeys: 1 },
    read: () => Effect.void,
  })
  const selected = selectStreams([definePipeline({ id: 'mail', streams: [stream] })], [])
  const work = await resolvePartitions(selected, { addressOnly: true, partitionKeys: ['retired'] })
  expect(work[0]?.namespaceId).toBe(namespaceForPartition(stream.id, 'retired'))
})

test('a legacy reader cannot mutate a partition cutoff or the aggregate timestamp', async () => {
  const cutoff = new Date('2026-12-13T00:00:00.000Z')
  const observed: string[] = []
  const legacy = defineStream({
    id: 'legacy', destination,
    async *read(context) {
      context.cutoff.setUTCFullYear(2000)
      yield { rows: [] }
    },
  })
  const partitioned = Sync.definePartitionedStream({
    id: 'mail.inbox', destination, partitions: { keys: ['support'], maxKeys: 1 },
    read: (context) => Effect.sync(() => { observed.push(context.cutoff.toISOString()) }),
  })
  const selected = selectStreams([definePipeline({ id: 'mixed', maxStreams: 1, streams: [legacy, partitioned] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal: createMemoryJournal(), destination: createMemoryDestination(), now: () => cutoff,
  })
  expect(result.ok).toBe(true)
  expect(result.cutoff).toBe('2026-12-13T00:00:00.000Z')
  expect(observed).toEqual([result.cutoff])
})

test('a failed partition history lookup leaves unrelated streams runnable', async () => {
  const partitioned = Sync.definePartitionedStream({
    id: 'mail.inbox', destination, partitions: { keys: ['support'], maxKeys: 1 },
    read: () => Effect.die('unverified history must never run a reader'),
  })
  const legacy = defineStream({
    id: 'legacy', destination,
    async *read() { yield { rows: [{ id: 'legacy', raw: {} }] } },
  })
  const selected = selectStreams([definePipeline({ id: 'mixed', streams: [legacy, partitioned] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    destination: createMemoryDestination(),
    journal: {
      ...createMemoryJournal(),
      async readPartitionHistory() { throw new Error('history unavailable') },
    },
  })
  expect(result.ok).toBe(false)
  expect(result.streams).toMatchObject([
    { streamId: 'legacy', outcome: 'succeeded', rows: 1 },
    { streamId: 'mail.inbox', partitionKey: 'support', outcome: 'failed', error: expect.stringContaining('history unavailable') },
  ])
})
