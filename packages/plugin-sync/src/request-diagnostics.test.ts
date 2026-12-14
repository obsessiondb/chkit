import { expect, test } from 'bun:test'

import { rawTable } from '@chkit/core'
import { Effect } from 'effect'

import { Sync } from './effect.js'
import { HttpError } from './errors.js'
import { runIngestion } from './executor.js'
import { paginate } from './paginate.js'
import { definePipeline, defineStream, selectStreams } from './registry.js'
import { createMemoryDestination, createMemoryJournal } from './testing.js'
import type { AnyStreamDefinition, Fetch } from './types.js'

const url = 'https://private.example.test/private-id?access_token=private-key'
const destination = rawTable({ database: 'test', name: 'rows' })

async function run(stream: AnyStreamDefinition, fetch: Fetch) {
  const journal = createMemoryJournal()
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  const logs: string[] = []
  const result = await runIngestion({ selected, backfill: undefined }, {
    destination: createMemoryDestination(), journal, fetch, retry: { retries: 1, minTimeout: 1 },
    log: (message) => logs.push(message),
  })
  expect(result.streams[0]?.outcome).toBe('failed')
  expect(JSON.stringify({ result, events: journal.events, logs })).not.toContain('private')
  expect(journal.events.some((e) => e.eventKind === 'work_finished' && e.workState === 'failed')).toBe(true)
  return { result, events: journal.events }
}

test.each(['Sync.fetch', 'context.fetch', 'paginate'])('%s retains HTTP details in process only', async (mode) => {
  const seen: unknown[] = []
  const descriptor = { id: 'items', destination }
  const stream = mode === 'Sync.fetch'
    ? Sync.defineStream({ ...descriptor, read: () => Sync.fetch(url, undefined, { replay: 'safe' }).pipe(
      Effect.tapError((error) => Effect.sync(() => { seen.push(error) })), Effect.asVoid,
    ) })
    : defineStream({ ...descriptor, async *read(context) {
      const fetchPage = async () => {
        await context.fetch(url)
        return { items: [], next: undefined }
      }
      try {
        if (mode === 'paginate') {
          for await (const page of paginate({ context, label: url, fetchPage })) yield { rows: page.items }
        } else await fetchPage()
      } catch (error) {
        seen.push(error)
        throw error
      }
    } })
  const { result, events } = await run(stream, async () => {
    const response = new Response('private-body', { status: 503, statusText: 'private-status', headers: { authorization: 'private-header' } })
    Object.defineProperty(response, 'url', { value: url })
    return response
  })
  expect(seen[0]).toBeInstanceOf(HttpError)
  expect(seen[0]).toMatchObject({ status: 503, body: 'private-body' })
  expect(result.streams[0]?.error).toContain('HTTP 503')
  expect(events.filter((e) => e.eventKind === 'retry_scheduled')).toMatchObject([{ errorClass: 'transient' }])
  expect(events.find((e) => e.eventKind === 'work_finished')?.errorClass).toBe('transient')
})

test('pagination never renders a repeated continuation or transport URL', async () => {
  const stream = defineStream({
    id: 'items', destination, async *read(context) {
      for await (const page of paginate({
        context, initial: { cursor: 'private-cursor' }, label: url,
        fetchPage: async () => {
          await context.fetch(url)
          return { items: [], next: { cursor: 'private-cursor' } }
        },
      })) yield { rows: page.items }
    },
  })
  let calls = 0
  const { result, events } = await run(stream, async () => {
    if (++calls === 1) throw Object.assign(new Error(url), { code: 'ECONNRESET' })
    return Response.json({})
  })
  expect(result.streams[0]?.error).toContain('repeated continuation')
  expect(events.filter((e) => e.eventKind === 'retry_scheduled')).toHaveLength(1)
})

test.each(['sink', 'host'])('a pending fetch keeps the %s abort reason in executor diagnostics', async (mode) => {
  const journal = createMemoryJournal()
  const host = new AbortController()
  const reason = new Error(mode === 'host' ? 'Operator requested shutdown' : 'Insert rejected')
  const pending = Promise.withResolvers<void>()
  const stream = defineStream({
    id: 'items', destination, async *read(context) {
      if (mode === 'sink') yield { id: 'first', rows: [{ id: 'one', raw: {} }] }
      await context.fetch(url)
    },
  })
  const selected = selectStreams([definePipeline({ id: 'test', streams: [stream] })], [])
  const result = await runIngestion({ selected, backfill: undefined }, {
    journal, signal: host.signal,
    destination: { async insert() { await pending.promise; throw reason } },
    fetch: async (_, init) => new Promise<Response>((_, reject) => {
      const signal = init?.signal
      if (!signal) throw new Error('Expected a fetch signal')
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      pending.resolve()
      if (mode === 'host') host.abort(reason)
    }),
  })
  expect(result.streams[0]?.error).toBe(reason.message)
  expect(journal.events.find((event) => event.eventKind === 'work_finished')?.detail.error).toBe(reason.message)
})

test.each(['warehouse.read', 'warehouse.read?key=private', '/private/path', url])('Promise diagnostics validate %s without HTTP status', async (label) => {
  for (const mapped of [false, true]) {
    const call = async () => {
      throw Object.assign(new Error('private-credentials', { cause: new Error(url) }), { code: mapped ? 'ECONNRESET' : 'private-code' })
    }
    const stream = Sync.defineStream({
      id: 'items', destination, read: () => mapped
        ? Sync.request(label, { replay: 'safe', mapError: () => new Error('private-domain') }, call)
        : Sync.request(label, { replay: 'safe' }, call),
    })
    const { result, events } = await run(stream, async () => { throw new Error('Unexpected fetch') })
    const errorClass = mapped ? 'transient' : 'unknown'
    const operation = label === 'warehouse.read' ? 'warehouse.read, ' : ''
    const error = `Sync request failed (${operation}${errorClass}).`
    expect(result.streams[0]?.error).toBe(error)
    expect(events.find((event) => event.eventKind === 'work_finished')).toMatchObject({ errorClass, detail: { error } })
    const retries = events.filter((event) => event.eventKind === 'retry_scheduled')
    expect(retries).toHaveLength(mapped ? 1 : 0)
    if (mapped) expect(retries[0]).toMatchObject({ errorClass, detail: { error } })
  }
})
