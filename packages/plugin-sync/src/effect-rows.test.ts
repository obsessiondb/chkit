import { snapshotNativeRows } from './native-rows.js'
import { expect, test } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Effect, Schema } from 'effect'

import { toJsonRow } from './destination.js'
import { Sync } from './effect.js'
import { runIngestion } from './executor.js'
import { definePipeline, defineStream, selectStreams } from './registry.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'
import type { AnyStreamDefinition } from './types.js'

test('native emissions own a stable copy of rows before the reader moves on', async () => {
  const row = {
    id: 'original',
    raw: {
      time: new Date('2026-10-01T00:00:00Z'),
      weights: new Map([[1n, { exact: 9007199254740993n }]]),
      scores: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
    },
  }
  const destination = rawTable({ database: 'test', name: 'snapshot' })
  const descriptor = { id: 'snapshot', destination }
  const original = structuredClone(row)
  const legacy = defineStream({ ...descriptor, async *read() { yield { rows: [original] } } })
  const native = Sync.defineStream({
    ...descriptor,
    read: ({ emit }) => Effect.gen(function* () {
      yield* emit([row])
      row.id = 'changed'
      row.raw.time.setUTCFullYear(2030)
      row.raw.weights.set(1n, { exact: 0n })
      row.raw.scores.fill(0)
    }),
  })
  const run = async (stream: AnyStreamDefinition) => {
    const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
    const sink = createMemoryDestination()
    const result = await runIngestion({ selected, backfill: undefined }, { destination: sink, journal: createMemoryJournal() })
    expect(result.streams[0]).toMatchObject({ outcome: 'succeeded', rows: 1 })
    return sink
  }

  const [baseline, sink] = await Promise.all([run(legacy), run(native)])
  expect(sink.tokens).toEqual(baseline.tokens)
  const stored = sink.tables.get('test.snapshot') ?? []
  expect(stored.map(toJsonRow)).toMatchObject([{
    id: 'original',
    raw: { time: '2026-10-01T00:00:00.000Z', weights: { '1': { exact: '9007199254740993' } }, scores: ['nan', 'inf', '-inf'] },
  }])
  expect(stored[0]?.raw).toMatchObject({
    time: new Date('2026-10-01T00:00:00Z'),
    weights: new Map([[1n, { exact: 9007199254740993n }]]),
    scores: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
  })
})

class Money {
  constructor(readonly cents: number) {}

  toJSON() {
    return String(this.cents / 100)
  }
}

test.each([
  ['class serializer', () => new Money(150)],
  ['own serializer', () => ({ cents: 150, toJSON: () => '1.5' })],
  ['overridden Date serializer', () => Object.assign(new Date(), { toJSON: () => '1.5' })],
] as const)('native rows reject an unsupported %s before it changes the payload', async (_label, createValue) => {
  const destination = rawTable({ database: 'test', name: 'money' })
  const descriptor = { id: 'money', destination, batchSize: 1 }
  const row = (money: unknown) => ({ id: 'original', raw: { money: new Map([['amount', money]]) } })
  const legacy = defineStream({
    ...descriptor,
    async *read() { yield { rows: [row(createValue())] } },
  })
  const rejected = Sync.defineStream({
    ...descriptor,
    incremental: Sync.cursorState({ id: 'money', version: 1, schema: Schema.Number }),
    read: ({ emit }) => emit([row(createValue())], { state: 1 }),
  })
  const mapped = Sync.defineStream({
    ...descriptor,
    read: ({ emit }) => emit([row(createValue().toJSON())]),
  })
  const run = async (stream: AnyStreamDefinition) => {
    const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
    const destination = createMemoryDestination()
    const journal = createMemoryJournal()
    const result = await runIngestion({ selected, backfill: undefined }, { destination, journal })
    return { result, destination, journal }
  }

  const [baseline, refused, projected] = await Promise.all([run(legacy), run(rejected), run(mapped)])
  expect(baseline.result.streams[0]).toMatchObject({ outcome: 'succeeded', rows: 1 })
  expect(refused.result.streams[0]).toMatchObject({
    outcome: 'failed',
    rows: 0,
    checkpointVersion: 0,
    error: expect.stringMatching(/Stream "money".*toJSON serializers to stored values before emitting/),
  })
  expect(refused.destination.tokens).toEqual([])
  expect(refused.journal.events.some((event) => event.eventKind === 'batch_committed')).toBe(false)
  expect(projected.result.streams[0]).toMatchObject({ outcome: 'succeeded', rows: 1 })
  expect(projected.destination.tokens).toEqual(baseline.destination.tokens)
  for (const { destination } of [baseline, projected]) {
    expect(destination.tables.get('test.money')?.map(toJsonRow)).toMatchObject([
      { id: 'original', raw: { money: { amount: '1.5' } } },
    ])
  }
})

test('a native chunk with an explicit ID still validates ClickHouse Map keys before loading', async () => {
  const stream = Sync.defineStream({
    id: 'unsupported-key',
    destination: rawTable({ database: 'test', name: 'money' }),
    read: ({ emit }) => emit([{ id: 'a', raw: new Map([[{ id: 'key' }, 1]]) }], { id: 'chunk' }),
  })
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  const destination = createMemoryDestination()
  const result = await runIngestion({ selected, backfill: undefined }, { destination, journal: createMemoryJournal() })
  expect(result.streams[0]).toMatchObject({
    outcome: 'failed',
    error: expect.stringContaining('Map keys must be strings, numbers or bigint for JSONEachRow.'),
  })
  expect(destination.tokens).toEqual([])
})

test('native row snapshots reject getters before evaluating them', () => {
  let reads = 0
  const getter = () => { reads += 1; return 'value' }
  const values = [
    Object.defineProperty({}, 'field', { enumerable: true, get: getter }),
    Object.defineProperty({}, 'toJSON', { get: getter }),
    Object.defineProperty([], '0', { get: getter }),
  ]
  for (const raw of values) {
    expect(() => snapshotNativeRows([{ id: 'a', raw }])).toThrow('accessors')
  }
  expect(reads).toBe(0)
})
