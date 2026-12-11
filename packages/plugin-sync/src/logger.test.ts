import { expect, mock, spyOn, test } from 'bun:test'

import type { LogFields, Logger } from '@chkit/core'

import { definePipeline, defineStream, rawRows, rawTable, runIngestion, selectStreams, type ExecutionEnv } from './index.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'

const table = rawTable({ database: 'app', name: 'events' })

test('runIngestion gives reader and outcome records the same run, stream, and backfill context', async () => {
  const { logger, records } = captureLogs()
  const stream = defineStream({
    id: 'app.events', destination: table,
    async *read({ logger }) {
      logger.debug('Fetched page', { page: 1 })
      yield { rows: rawRows([{ id: 1 }], (row) => String(row.id)) }
    },
  })
  const selected = selectStreams([definePipeline({ id: 'app', streams: [stream] })], [])
  const cutoff = new Date('2026-12-08T00:00:00.000Z')
  const log = mock((_message: string) => {})
  const result = await runIngestion({ selected, backfill: { id: 'december', from: undefined, to: undefined } }, {
    ...memoryEnv(), now: () => cutoff, logger, log,
  })

  expect(result.ok).toBe(true)
  expect(log).not.toHaveBeenCalled()
  const run = { runId: result.runId, backfillId: 'december' }
  const scope = { ...run, pipelineId: 'app', streamId: 'app.events', namespaceId: 'app.events#backfill:december' }
  expect(records).toEqual([
    {
      level: 'info', message: 'Sync run started',
      fields: { ...run, streamIds: ['app.events'], cutoff: cutoff.toISOString() },
    },
    { level: 'debug', message: 'Fetched page', fields: { ...scope, page: 1 } },
    {
      level: 'info', message: 'app.events#backfill:december: succeeded (1 rows, 1 batches, checkpoint v0)',
      fields: { ...scope, outcome: 'succeeded', rows: 1, batches: 1, chunks: 1, checkpointVersion: 0 },
    },
    { level: 'info', message: 'Sync run finished', fields: { ...run, ok: true, streams: 1, rows: 1 } },
  ])
})

test('runIngestion forwards text to the legacy callback and is quiet by default', async () => {
  const stream = defineStream({
    id: 'app.events', destination: table,
    async *read({ logger }) {
      logger.debug('Opening source reader')
      logger.info('Reading events', { batch: 1 })
      yield { rows: rawRows([{ id: 1 }], (row) => String(row.id)) }
    },
  })
  const selected = selectStreams([definePipeline({ id: 'app', streams: [stream] })], [])
  const request = { selected, backfill: undefined }
  const messages: string[] = []
  expect((await runIngestion(request, { ...memoryEnv(), log: (message) => messages.push(message) })).ok).toBe(true)
  expect(messages).toEqual(['Reading events', 'app.events: succeeded (1 rows, 1 batches, checkpoint v0)'])

  const consoleSpies = (['debug', 'log', 'info', 'warn', 'error'] as const).map((level) => spyOn(console, level).mockImplementation(() => {}))
  try {
    expect((await runIngestion(request, memoryEnv())).ok).toBe(true)
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled()
  } finally {
    for (const spy of consoleSpies) spy.mockRestore()
  }
})

test('runIngestion emits scoped errors and budget warnings', async () => {
  const { logger, records } = captureLogs()
  const failed = defineStream({
    id: 'app.failed', destination: table,
    read() { throw new Error('source unavailable') },
  })
  const bounded = defineStream({
    id: 'app.bounded', destination: table, budget: { maxChunks: 1 },
    async *read() { yield { rows: rawRows([{ id: 1 }], (row) => String(row.id)) } },
  })
  const selected = selectStreams([definePipeline({ id: 'app', streams: [failed, bounded] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, { ...memoryEnv(), logger })

  expect(result.ok).toBe(false)
  expect(records.filter(({ level }) => level === 'error')).toEqual([
    {
      level: 'error', message: 'app.failed: failed',
      fields: {
        runId: result.runId, pipelineId: 'app', streamId: 'app.failed', namespaceId: 'app.failed',
        outcome: 'failed', error: 'source unavailable', rows: 0, batches: 0, chunks: 0, checkpointVersion: 0,
      },
    },
  ])
  const scope = { runId: result.runId, pipelineId: 'app', streamId: 'app.bounded', namespaceId: 'app.bounded' }
  expect(records.filter(({ level }) => level === 'warn')).toEqual([
    {
      level: 'warn', message: 'app.bounded: execution budget exhausted; committed progress is preserved',
      fields: { ...scope, maxChunks: 1 },
    },
    {
      level: 'warn', message: 'app.bounded: budget_exhausted (1 rows, 1 batches, checkpoint v0)',
      fields: { ...scope, outcome: 'budget_exhausted', rows: 1, batches: 1, chunks: 1, checkpointVersion: 0 },
    },
    { level: 'warn', message: 'Sync run finished', fields: { runId: result.runId, ok: false, streams: 2, rows: 1 } },
  ])
})

test('runIngestion logs cancellation for running and queued streams', async () => {
  const { logger, records } = captureLogs()
  const controller = new AbortController()
  const running = defineStream({
    id: 'app.running', destination: table,
    async *read() {
      controller.abort(new Error('host stopped'))
      yield { rows: [] }
    },
  })
  const readQueued = mock(async function* () { yield { rows: [] } })
  const queued = defineStream({ id: 'app.queued', destination: table, read: readQueued })
  const selected = selectStreams([definePipeline({ id: 'app', maxStreams: 1, streams: [running, queued] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, { ...memoryEnv(), logger, signal: controller.signal })

  expect(result.streams.map(({ outcome }) => outcome)).toEqual(['cancelled', 'cancelled'])
  expect(readQueued).not.toHaveBeenCalled()
  const scope = { runId: result.runId, pipelineId: 'app', outcome: 'cancelled' }
  expect(records.filter(({ level, fields }) => level === 'warn' && fields?.streamId)).toMatchObject([
    { fields: { ...scope, streamId: 'app.running', error: 'host stopped' } },
    { fields: { ...scope, streamId: 'app.queued', error: 'execution interrupted before start' } },
  ])
})

test('runIngestion logs a fatal journal setup error and still rejects', async () => {
  const { logger, records } = captureLogs()
  const env = memoryEnv()
  env.journal.ensure = async () => { throw new Error('journal unavailable') }

  await expect(runIngestion({ selected: [], backfill: undefined }, { ...env, logger })).rejects.toThrow('journal unavailable')
  expect(records).toMatchObject([
    { level: 'info', message: 'Sync run started', fields: { runId: expect.any(String) } },
    { level: 'error', message: 'Sync run failed', fields: { runId: records[0]?.fields?.runId, error: 'journal unavailable' } },
  ])
})

const sinkFailures = [
  { name: 'throws', fail() { throw new Error('sink unavailable') } },
  { name: 'rejects', fail() { return Promise.reject(new Error('sink unavailable')) } },
]

test.each(sinkFailures)('runIngestion commits both streams when the sink $name', async ({ fail }) => {
  const journal = createMemoryJournal()
  const siblingStarted = Promise.withResolvers<void>()
  const firstOutcome = Promise.withResolvers<void>()
  const first = defineStream({
    id: 'app.first', destination: table,
    async *read({ attempt, logger }) {
      await attempt(() => siblingStarted.promise)
      logger.debug('Reading first page')
      logger.warn('Provider warning')
      yield { rows: rawRows([{ id: 1 }], (row) => String(row.id)) }
    },
  })
  const sibling = defineStream({
    id: 'app.sibling', destination: table,
    async *read({ attempt }) {
      siblingStarted.resolve()
      await attempt(() => firstOutcome.promise)
      yield { rows: rawRows([{ id: 2 }], (row) => String(row.id)) }
    },
  })
  const debug = mock<Logger['debug']>(fail)
  const warn = mock<Logger['warn']>(fail)
  let firstCommitted = false
  const info = mock((_message: string, fields?: LogFields) => {
    if (fields?.streamId === first.id && fields.outcome === 'succeeded') {
      firstCommitted = journal.events.some((event) => event.namespaceId === first.id && event.eventKind === 'batch_committed')
      firstOutcome.resolve()
    }
    return fail()
  })
  const selected = selectStreams([definePipeline({ id: 'app', streams: [first, sibling] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: createMemoryDestination(), logger: { debug, info, warn, error: fail }, maxDurationMs: 2_000,
  })

  expect(result.ok).toBe(true)
  expect(firstCommitted).toBe(true)
  expect(result.streams).toMatchObject([
    { streamId: first.id, outcome: 'succeeded', rows: 1 },
    { streamId: sibling.id, outcome: 'succeeded', rows: 1 },
  ])
  expect(debug).toHaveBeenCalledWith('Reading first page', expect.objectContaining({ streamId: first.id }))
  expect(warn).toHaveBeenCalledWith('Provider warning', expect.objectContaining({ streamId: first.id }))
  expect(info.mock.calls.map(([message]) => message)).toEqual([
    'Sync run started',
    'app.first: succeeded (1 rows, 1 batches, checkpoint v0)',
    'app.sibling: succeeded (1 rows, 1 batches, checkpoint v0)',
    'Sync run finished',
  ])
  expect(journal.events.at(-1)).toMatchObject({
    eventKind: 'run_finished', runId: result.runId, workState: 'succeeded',
    detail: { outcomes: { [first.id]: 'succeeded', [sibling.id]: 'succeeded' } },
  })
})

test.each(sinkFailures)('runIngestion preserves the journal setup error when the sink $name', async ({ fail }) => {
  const env = memoryEnv()
  const journalError = new Error('journal unavailable')
  env.journal.ensure = async () => { throw journalError }
  const { logger } = captureLogs()
  const error = mock<Logger['error']>(fail)

  await expect(runIngestion({ selected: [], backfill: undefined }, { ...env, logger: { ...logger, error } })).rejects.toBe(journalError)
  expect(error).toHaveBeenCalledWith('Sync run failed', expect.objectContaining({ error: journalError.message }))
})

function memoryEnv(): ExecutionEnv {
  return { journal: createMemoryJournal(), destination: createMemoryDestination() }
}

function captureLogs() {
  const records: Array<{ level: keyof Logger; message: string; fields: LogFields | undefined }> = []
  const record = (level: keyof Logger): Logger['info'] => (message, fields) => { records.push({ level, message, fields }) }
  return { records, logger: { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') } }
}
