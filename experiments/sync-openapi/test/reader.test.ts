import { expect, test } from 'bun:test'
import {
  definePipeline, type Fetch, type PipelineDefinition, rawRows, rawTable, runIngestion, selectStreams,
} from '@chkit/plugin-sync'
import { PublicationError, Sync } from '@chkit/plugin-sync/effect'
import { createMemoryDestination, createMemoryJournal } from '@chkit/plugin-sync/testing'
import { Cause, Context, Effect, Exit, Layer, Result, Schema } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import * as Api from '../generated/types.js'
import { issues } from '../issues.js'
import { list } from '../operation.js'
import { base, checked } from '../provider.js'
import { fixture } from './fixture.js'

const destination = rawTable({ database: 'demo', name: 'issues' })
const page = { items: [{ id: 'row' }] }

function run(streams: PipelineDefinition['streams'], fetch: Fetch) {
  return execute(definePipeline({ id: 'demo', streams }), fetch)
}

async function execute(pipeline: PipelineDefinition, fetch: Fetch) {
  const journal = createMemoryJournal()
  const sink = createMemoryDestination()
  const logs: string[] = []
  const selected = selectStreams([pipeline], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, destination: sink, fetch, log: message => logs.push(message),
    retry: { retries: 1, minTimeout: 1, randomize: false, maxRetryTime: 2000 },
  })
  return { journal, sink, result, logs }
}

test('empty cursor, nested extensions, own __proto__ and constructor survive publication', async () => {
  const body = '{"items":[{"id":"a","__proto__":{"safe":true},"constructor":"demo","nested":[{"variant":"new","more":[null,1]}]}]}'
  const io = fixture(Response.json({ items: [], next: '' }), new Response(body))
  const { sink, result } = await run([issues(list)], io.fetch)
  expect(result.ok).toBe(true)
  expect(io.requests.map(req => req.url)).toEqual([`${base}/issues`, `${base}/issues?cursor=`])
  const stored = sink.tables.get('demo.issues')?.[0]?.raw
  expect(stored).toEqual(JSON.parse(body).items[0])
  expect(Object.hasOwn(Object(stored), '__proto__')).toBe(true)
})

test('empty pages with fresh cursors stop at the chunk budget', async () => {
  let count = 0
  const { result } = await run([{ ...issues(list), budget: { maxChunks: 3 } }],
    async () => Response.json({ items: [], next: String(++count) }))
  expect(result.streams[0]).toMatchObject({ outcome: 'budget_exhausted', chunks: 3, rows: 0 })
  expect(count).toBe(3)
})

test('a failed page after an insert leaves the old watermark for the next run', async () => {
  const journal = createMemoryJournal()
  const sink = createMemoryDestination()
  const inserted = Promise.withResolvers<void>()
  const insert = sink.insert.bind(sink)
  sink.insert = async batch => { await insert(batch); inserted.resolve() }
  const stream = Sync.defineStream({
    id: 'issues', destination, batchSize: 1,
    incremental: Sync.cursorState({ id: 'page', version: 1, schema: Schema.String }),
    read: ({ state, emit, checkpoint }) => Effect.gen(function* () {
      const first = yield* list(state)
      yield* emit(rawRows(first.items, item => item.id))
      if (first.next != null) {
        const second = yield* list(first.next)
        yield* emit(rawRows(second.items, item => item.id))
      }
      yield* checkpoint('old')
    }),
  })
  const selected = selectStreams([definePipeline({ id: 'demo', streams: [stream] })], [])
  const execute = (fetch: Fetch) => runIngestion({ selected, backfill: undefined }, {
    journal, destination: sink, fetch, retry: { retries: 0 },
  })
  expect((await execute(fixture(Response.json({ items: [] })).fetch)).ok).toBe(true)
  const before = await journal.readCheckpoint('issues')
  expect(before.envelope?.state).toBe('old')
  const failed = fixture(Response.json({ ...page, next: 'second' }), async () => {
    await inserted.promise
    return new Response('invalid')
  })
  expect((await execute(failed.fetch)).ok).toBe(false)
  expect(sink.tables.get('demo.issues')).toHaveLength(1)
  const after = await journal.readCheckpoint('issues')
  expect(after.version).toBe(before.version)
  expect(after.envelope).toEqual(before.envelope)
  const rerun = fixture(Response.json(page))
  expect((await execute(rerun.fetch)).ok).toBe(true)
  expect(rerun.requests[0]?.url).toBe(`${base}/issues?cursor=old`)
})

test('nested Promise requests fail clearly without sending', async () => {
  const io = fixture()
  const nested = Sync.requestEffect('outer.call', { replay: 'safe' },
    Sync.request('inner.call', { replay: 'safe' }, async (_, fetch) => fetch(base)))
  const exit = Result.getOrThrow(await io.run(Effect.exit(nested)))
  expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain('inside another request')
  expect(io.requests).toHaveLength(0)
})

test('the generated client receives pipeline services and a fresh scope on each send', async () => {
  class Origin extends Context.Service<Origin, string>()('demo/Origin') {}
  const events: string[] = []
  const layer = Layer.succeed(Origin, base)
  const pipeline = Sync.definePipeline({
    id: 'demo', layer,
    streams: author => [author.defineStream({
      id: 'issues', destination, read: ({ emit }) => Effect.gen(function* () {
        const data = yield* Sync.requestEffect('issues.list', { replay: 'safe' }, checked(Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient
          const api = Api.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(yield* Origin)))
          events.push('open')
          yield* Effect.addFinalizer(() => Effect.sync(() => { events.push('closed') }))
          return yield* api.listIssues(undefined)
        })))
        yield* emit(rawRows(data.items, item => item.id))
      }),
    })],
  })
  const io = fixture(new Response('busy', { status: 503 }), Response.json(page))
  const { result } = await execute(pipeline, io.fetch)
  expect(result.ok).toBe(true)
  expect(events).toEqual(['open', 'closed', 'open', 'closed'])
})

test('invalid publication is a typed error outside the request', async () => {
  const io = fixture(Response.json(page))
  let observed: unknown
  const stream = Sync.defineStream({
    id: 'issues', destination, read: ({ emit }) => Effect.gen(function* () {
      const data = yield* list()
      observed = yield* Effect.flip(emit(rawRows(data.items, item => item.id), { id: '' }))
    }),
  })
  const { result, sink } = await run([stream], io.fetch)
  expect(result.ok).toBe(true)
  expect(observed).toBeInstanceOf(PublicationError)
  expect(observed).toMatchObject({ operation: 'emit', reason: 'invalid_id' })
  expect(sink.tables.size).toBe(0)
  expect(io.requests).toHaveLength(1)
})

test('request failures and cursor cycles keep provider data out of the journal and result', async () => {
  const secret = 'sensitive-fixture'
  const url = `${base}/issues?key=${secret}`
  const raw = Sync.defineStream({ id: 'raw', destination, read: () => Effect.asVoid(Sync.fetch(url, undefined, { replay: 'never' })) })
  const http = Sync.defineStream({ id: 'http', destination, read: () => Effect.asVoid(
    Sync.requestEffect('issues.list', { replay: 'never' }, HttpClient.get(url))) })
  for (const stream of [raw, http, issues(list)]) {
    const io = fixture(new Response(secret, { status: 400 }))
    const { result, journal, logs } = await run([stream], io.fetch)
    expect(result.ok).toBe(false)
    expect(JSON.stringify([result, journal.events, logs])).not.toContain(secret)
  }
  const io = fixture(...[secret, 'other', secret].map(next => Response.json({ items: [], next })))
  const { result, journal, logs } = await run([issues(list)], io.fetch)
  expect(result.ok).toBe(false)
  expect(JSON.stringify([result, journal.events, logs])).not.toContain(secret)
})
