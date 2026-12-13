import { expect, test } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Effect } from 'effect'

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
