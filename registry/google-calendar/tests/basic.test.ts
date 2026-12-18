import { expect, test } from 'bun:test'
import { runIngestion, selectStreams, type PipelineDefinition } from '@chkit/plugin-sync'
import { createMemoryDestination, createMemoryJournal } from '@chkit/plugin-sync/testing'

import { googleCalendarConfig, type GoogleCalendarReaderConfig } from '../config.js'
import { createGoogleCalendarPipeline } from '../pipeline.js'

const fixtureConfig = { ...googleCalendarConfig, accessToken: 'fixture' }

test('Calendar resumes an acknowledged page and promotes only the terminal sync token', async () => {
  const urls: URL[] = []
  const env = calendarEnv((url) => {
    urls.push(url)
    return Response.json(url.searchParams.has('pageToken')
      ? { items: [{ id: 'cancelled', status: 'cancelled' }], nextSyncToken: 'sync-1' }
      : { items: [{ id: 'series', recurrence: ['RRULE:FREQ=WEEKLY'] }], nextPageToken: 'next' })
  })
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  const interrupted = await runIngestion(request(1), { ...env, journal, destination })
  expect(interrupted.streams[0]?.outcome).toBe('budget_exhausted')
  expect((await journal.readCheckpoint('google-calendar.events')).envelope?.state).toMatchObject({ pageToken: 'next' })
  const resumed = await runIngestion(request(), { ...env, journal, destination })
  expect(resumed.ok).toBe(true)
  expect(urls.map((url) => url.searchParams.get('pageToken'))).toEqual([null, 'next'])
  expect((await journal.readCheckpoint('google-calendar.events')).envelope?.state).toMatchObject({ syncToken: 'sync-1', calendarId: 'calendar@example.com' })
  expect(destination.tables.get('default.google_calendar_events_raw')?.map((row) => row.raw)).toEqual([
    { id: 'series', recurrence: ['RRULE:FREQ=WEEKLY'] }, { id: 'cancelled', status: 'cancelled' },
  ])
  for (const url of urls) {
    expect(url.searchParams.get('singleEvents')).toBe('false')
    expect(url.searchParams.get('showDeleted')).toBe('true')
    expect(url.searchParams.has('timeMin')).toBe(false)
    expect(url.searchParams.has('timeMax')).toBe(false)
  }
})

test('Calendar keeps the input sync token across empty delta pages', async () => {
  let bootstrap = true
  const inputs: Array<string | null> = []
  const env = calendarEnv((url) => {
    inputs.push(url.searchParams.get('syncToken'))
    if (bootstrap) return Response.json({ items: [], nextSyncToken: 'sync-1' })
    return Response.json(url.searchParams.has('pageToken')
      ? { items: [], nextSyncToken: 'sync-2' }
      : { items: [], nextPageToken: 'delta-next' })
  })
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(), { ...env, journal, destination })).ok).toBe(true)
  bootstrap = false
  expect((await runIngestion(request(), { ...env, journal, destination })).ok).toBe(true)
  expect(inputs).toEqual([null, 'sync-1', 'sync-1'])
  expect((await journal.readCheckpoint('google-calendar.events')).envelope?.state).toMatchObject({ syncToken: 'sync-2' })
})

test('Calendar preserves native event structure and replaces an exception with its sparse cancellation', async () => {
  const series = {
    id: 'series', status: 'confirmed', recurrence: ['RRULE:FREQ=WEEKLY'],
    attendees: [{ email: 'guest@example.com', responseStatus: 'accepted' }],
    organizer: { email: 'owner@example.com' }, reminders: { useDefault: false, overrides: [{ method: 'email', minutes: 30 }] },
    conferenceData: { conferenceId: 'abc-defg-hij', entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' }] },
    attachments: [{ fileId: 'file-1', fileUrl: 'https://drive.google.com/file/d/file-1/view' }],
    extendedProperties: { private: { custom: 'retained' } },
  }
  const exception = { id: 'exception', recurringEventId: series.id, originalStartTime: { dateTime: '2026-10-06T09:00:00Z' }, summary: 'Moved occurrence' }
  const cancellation = { id: exception.id, status: 'cancelled', recurringEventId: series.id, originalStartTime: exception.originalStartTime }
  const calls: URL[] = []
  const fetch = async (input: string | URL) => {
    const url = new URL(input)
    calls.push(url)
    return Response.json(url.pathname.endsWith('/events')
      ? url.searchParams.has('syncToken') ? { items: [cancellation], nextSyncToken: 'sync-2' } : { items: [series, exception], nextSyncToken: 'sync-1' }
      : { id: 'calendar@example.com' })
  }
  const pipeline = createGoogleCalendarPipeline(fixtureConfig)
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const input = { selected: selectStreams([pipeline], ['resource:events']), backfill: undefined }
  expect((await runIngestion(input, { fetch, journal, destination })).ok).toBe(true)
  expect(destination.tables.get('default.google_calendar_events_raw')?.map((row) => row.raw)).toEqual([series, exception])
  expect((await runIngestion(input, { fetch, journal, destination })).ok).toBe(true)
  const latest = new Map(destination.tables.get('default.google_calendar_events_raw')?.map((row) => [row.id, row.raw]))
  expect(latest.size).toBe(2)
  expect(latest.get(JSON.stringify(['google-calendar.primary', 'calendar@example.com', exception.id]))).toEqual(cancellation)
  expect(calls.filter((url) => url.pathname.endsWith('/events')).map((url) => url.searchParams.get('syncToken'))).toEqual([null, 'sync-1'])
  expect(calls).toHaveLength(4)
})

test('Calendar retains its page checkpoint after a lost terminal acknowledgement', async () => {
  const env = calendarEnv((url) => Response.json(url.searchParams.has('pageToken')
    ? { items: [{ id: 'second' }], nextSyncToken: 'sync-1' }
    : { items: [{ id: 'first' }], nextPageToken: 'next' }))
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  const first = await runIngestion(request(), { ...env, journal, destination: {
    insert: async (input) => {
      await destination.insert(input)
      if (input.rows.some((row) => JSON.stringify(row.raw).includes('second'))) throw new Error('fixture acknowledgement lost')
    },
  } })
  expect(first.ok).toBe(false)
  expect(destination.tables.get('default.google_calendar_events_raw')).toHaveLength(2)
  expect((await journal.readCheckpoint('google-calendar.events')).envelope?.state).toMatchObject({ pageToken: 'next' })
  expect((await runIngestion(request(), { ...env, journal, destination })).ok).toBe(true)
  expect((await journal.readCheckpoint('google-calendar.events')).envelope?.state).toMatchObject({ syncToken: 'sync-1' })
  expect(destination.tables.get('default.google_calendar_events_raw')).toHaveLength(2)
})

test('Calendar reboots an expired sync without deleting raw observations', async () => {
  let changed = false
  const inputs: Array<string | null> = []
  const env = calendarEnv((url) => {
    inputs.push(url.searchParams.get('syncToken'))
    if (!changed) return Response.json({ items: [{ id: 'old' }], nextSyncToken: 'expired' })
    return url.searchParams.has('syncToken') ? new Response('expired', { status: 410 }) : Response.json({ items: [], nextSyncToken: 'fresh' })
  })
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(), { ...env, journal, destination })).ok).toBe(true)
  changed = true
  expect((await runIngestion(request(), { ...env, journal, destination })).ok).toBe(true)
  expect(inputs).toEqual([null, 'expired', null])
  expect(destination.tables.get('default.google_calendar_events_raw')).toHaveLength(1)
  expect((await journal.readCheckpoint('google-calendar.events')).envelope?.state).toMatchObject({ syncToken: 'fresh' })
})

test('Calendar rejects malformed terminal pages and repeated page tokens', async () => {
  const missingSyncToken = calendarEnv(() => Response.json({ items: [] }))
  expect((await runIngestion(request(), { ...missingSyncToken, journal: createMemoryJournal(), destination: createMemoryDestination() })).ok).toBe(false)
  const repeatedPageToken = calendarEnv(() => Response.json({ items: [], nextPageToken: 'same' }))
  expect((await runIngestion(request(), { ...repeatedPageToken, journal: createMemoryJournal(), destination: createMemoryDestination() })).ok).toBe(false)
  expect(() => fixturePipeline().streams[0]?.incremental.parseState({ scope: 'another source' })).toThrow('scope')
})

test('Calendar refuses to reuse a checkpoint after primary changes accounts', async () => {
  let calendar = 'first@example.com'
  let eventRequests = 0
  const env = calendarEnv(() => { eventRequests += 1; return Response.json({ items: [], nextSyncToken: 'sync-1' }) }, () => calendar)
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(), { ...env, journal, destination })).ok).toBe(true)
  calendar = 'second@example.com'
  const result = await runIngestion(request(), { ...env, journal, destination })
  expect(result.ok).toBe(false)
  expect(result.streams[0]?.error).toContain('different authenticated calendar')
  expect(eventRequests).toBe(1)
})

test('Calendar safely restarts a rejected page token within the same sync', async () => {
  let reject = true
  const inputs: Array<string | null> = []
  const env = calendarEnv((url) => {
    inputs.push(url.searchParams.get('pageToken'))
    if (url.searchParams.has('pageToken') && reject) { reject = false; return new Response('invalid page token', { status: 400 }) }
    return Response.json(url.searchParams.has('pageToken')
      ? { items: [], nextSyncToken: 'sync-1' }
      : { items: [{ id: 'first' }], nextPageToken: 'next' })
  })
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(), { ...env, journal, destination })).ok).toBe(true)
  expect(inputs).toEqual([null, 'next', null, 'next'])
  expect(new Set(destination.tables.get('default.google_calendar_events_raw')?.map((row) => row.id)).size).toBe(1)
  expect((await journal.readCheckpoint('google-calendar.events')).envelope?.state).toMatchObject({ syncToken: 'sync-1' })
})

test('Calendar rejects unsupported explicit occurrence backfill bounds before requesting Google', async () => {
  let requested = false
  const env = calendarEnv(() => { requested = true; return Response.json({ items: [], nextSyncToken: 'sync-1' }) })
  const result = await runIngestion({ ...request(), backfill: { id: 'dates', from: new Date('2026-10-01T00:00:00Z'), to: new Date('2026-10-05T00:00:00Z') } }, { ...env, journal: createMemoryJournal(), destination: createMemoryDestination() })
  expect(result.ok).toBe(false)
  expect(result.streams[0]?.error).toContain('does not accept date bounds')
  expect(requested).toBe(false)
})

test('Calendar carries reset debt through serialized fresh runs and successful nonterminal replay', async () => {
  let rejected = 0
  const env = calendarEnv((url) => {
    if (url.searchParams.has('pageToken')) { rejected += 1; return new Response('expired page token', { status: 400 }) }
    return Response.json({ items: [{ id: 'first' }], nextPageToken: 'next' })
  })
  const destination = createMemoryDestination()
  const initial = createMemoryJournal()
  expect((await runIngestion(request(1), { ...env, journal: initial, destination })).streams[0]?.outcome).toBe('budget_exhausted')
  const afterInitial = restoredJournal(initial)
  expect((await runIngestion(request(1), { ...env, journal: afterInitial, destination })).streams[0]?.outcome).toBe('budget_exhausted')
  expect((await afterInitial.readCheckpoint('google-calendar.events')).envelope?.state).toMatchObject({ recoveryCount: 1 })
  expect((await afterInitial.readCheckpoint('google-calendar.events')).envelope?.state).not.toHaveProperty('pageToken')
  const afterReset = restoredJournal(afterInitial)
  expect((await runIngestion(request(1), { ...env, journal: afterReset, destination })).streams[0]?.outcome).toBe('budget_exhausted')
  const replayCheckpoint = await afterReset.readCheckpoint('google-calendar.events')
  expect(replayCheckpoint.envelope?.state).toMatchObject({ recoveryCount: 1, pageToken: 'next' })
  const afterReplay = restoredJournal(afterReset)
  const stopped = await runIngestion(request(2), { ...env, journal: afterReplay, destination })
  expect(stopped.ok).toBe(false)
  expect(stopped.streams[0]?.error).toContain('across resumed runs')
  expect(stopped.streams[0]?.error).toContain('editable stream chunk budget')
  expect((await afterReplay.readCheckpoint('google-calendar.events')).version).toBe(replayCheckpoint.version)
  expect(rejected).toBe(2)
  expect(() => fixturePipeline().streams[0]?.incremental.parseState({ ...JSON.parse(JSON.stringify(replayCheckpoint.envelope?.state)), recoveryCount: 2 })).toThrow('recoveryCount')
})

test('Calendar factory snapshots installation settings and its access token while resuming an empty terminal page', async () => {
  const settings = { ...googleCalendarConfig, sourceId: 'calendar.work', streamPrefix: 'calendar.work', calendarId: 'work' }
  const config = { ...settings, maxChunks: 1, accessToken: 'initial' }
  const requests: Array<{ url: URL; authorization: string | null }> = []
  const fetch = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    requests.push({ url, authorization: new Headers(init?.headers).get('Authorization') })
    return Response.json(url.pathname.endsWith('/events')
      ? url.searchParams.has('pageToken')
        ? { items: [], nextSyncToken: 'work-sync' }
        : { items: [{ id: 'first', custom: { original: true } }], nextPageToken: 'work-next' }
      : { id: 'work@example.com' })
  }
  const pipeline = createGoogleCalendarPipeline(config)
  config.sourceId = 'edited-after-construction'
  config.streamPrefix = 'edited-after-construction'
  config.calendarId = 'edited-after-construction'
  config.accessToken = 'edited-after-construction'
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect(pipeline.id).toBe('calendar.work')
  expect(pipeline.streams[0]?.incremental.id).toBe('calendar.work.sync-token')
  expect((await runIngestion({ selected: selectStreams([pipeline], ['resource:events']), backfill: undefined }, { fetch, journal, destination })).streams[0]?.outcome).toBe('budget_exhausted')
  expect((await journal.readCheckpoint('calendar.work.events')).envelope?.state).toMatchObject({ pageToken: 'work-next' })
  const rotated = createGoogleCalendarPipeline({ ...settings, maxChunks: 20, accessToken: 'rotated' })
  expect((await runIngestion({ selected: selectStreams([rotated], []), backfill: undefined }, { fetch, journal, destination })).ok).toBe(true)
  expect(requests.map(({ authorization }) => authorization)).toEqual(['Bearer initial', 'Bearer initial', 'Bearer rotated', 'Bearer rotated'])
  expect(requests.map(({ url }) => [url.pathname, url.searchParams.get('pageToken')])).toEqual([
    ['/calendar/v3/calendars/work', null], ['/calendar/v3/calendars/work%40example.com/events', null],
    ['/calendar/v3/calendars/work', null], ['/calendar/v3/calendars/work%40example.com/events', 'work-next'],
  ])
  expect((await journal.readCheckpoint('calendar.work.events')).envelope?.state).toMatchObject({ syncToken: 'work-sync' })
  expect((await journal.readCheckpoint('google-calendar.events')).version).toBe(0)
  expect(destination.tables.get('default.google_calendar_events_raw')?.[0]).toMatchObject({
    id: JSON.stringify(['calendar.work', 'work@example.com', 'first']), raw: { id: 'first', custom: { original: true } },
  })
})

test('Calendar factory rejects source changes under an existing stream prefix before another request', async () => {
  let requests = 0
  const fetch = async (input: string | URL) => {
    requests += 1
    return Response.json(new URL(input).pathname.endsWith('/events') ? { items: [], nextSyncToken: 'first' } : { id: 'calendar@example.com' })
  }
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  const pipeline = createGoogleCalendarPipeline(fixtureConfig)
  expect((await runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, { fetch, journal, destination })).ok).toBe(true)
  const changed = createGoogleCalendarPipeline({ ...fixtureConfig, sourceId: 'different-installation' })
  const result = await runIngestion({ selected: selectStreams([changed], []), backfill: undefined }, { fetch, journal, destination })
  expect(result.ok).toBe(false)
  expect(result.streams[0]?.error).toContain('scope changed')
  expect(requests).toBe(2)
})

test.each([[401, 'permanent'], [410, 'permanent'], [500, 'transient']] as const)('Calendar events preserve HTTP %i diagnostics', async (status, errorClass) => {
  const env = calendarEnv(() => new Response('sensitive fixture', { status }))
  const journal = createMemoryJournal()
  const result = await runIngestion(request(), { ...env, journal, destination: createMemoryDestination(), retry: { retries: 0 } })
  const failure = result.streams[0]
  expect(failure).toMatchObject({ outcome: 'failed', rows: 0, chunks: 0, checkpointVersion: 0 })
  expect(failure?.error).toContain(`HTTP ${status}`)
  expect(journal.events.find((event) => event.eventKind === 'work_finished')).toMatchObject({
    workState: 'failed', errorClass, detail: { status, error: failure?.error },
  })
  expect(await journal.readCheckpoint('google-calendar.events')).toMatchObject({ version: 0, lastSuccessSeq: 0 })
  expect(JSON.stringify({ result, events: journal.events })).not.toContain('sensitive fixture')
})

test('Calendar retries Google 403 rate-limit reasons like 429 and keeps other 403 responses permanent', async () => {
  for (const [reason, retried] of [['rateLimitExceeded', true], ['userRateLimitExceeded', true], ['forbidden', false], ['quotaExceeded', false]] as const) {
    let rejected = false
    const requests: string[] = []
    const env = calendarEnv((url) => {
      requests.push(url.pathname)
      if (rejected) return Response.json({ items: [{ id: 'after-limit' }], nextSyncToken: 'sync-1' })
      rejected = true
      return Response.json({ error: { errors: [{ domain: 'usageLimits', reason, message: reason }], code: 403, message: reason } }, { status: 403, headers: { 'Retry-After': '0' } })
    })
    const pipeline = createGoogleCalendarPipeline(fixtureConfig)
    const journal = createMemoryJournal(), destination = createMemoryDestination()
    const result = await runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, { ...env, retry: { retries: 1, minTimeout: 0, maxTimeout: 0 }, journal, destination })
    expect(result.ok, reason).toBe(retried)
    expect(requests, reason).toHaveLength(retried ? 2 : 1)
    expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled').map((event) => event.errorClass), reason).toEqual(retried ? ['rate_limited'] : [])
    expect(destination.tables.get('default.google_calendar_events_raw')?.length ?? 0, reason).toBe(retried ? 1 : 0)
  }
})

test('Calendar rejects an invalid chunk budget before any request', async () => {
  for (const maxChunks of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => request(undefined, fixturePipeline({ ...fixtureConfig, maxChunks }))).toThrow('maxChunks')
  }
  let requests = 0
  const unsafe = fixturePipeline({ ...fixtureConfig, maxChunks: Number.MAX_SAFE_INTEGER + 1 })
  const result = await runIngestion(request(undefined, unsafe), { fetch: async () => { requests += 1; return Response.json({}) }, retry: { retries: 0 }, journal: createMemoryJournal(), destination: createMemoryDestination() })
  expect(result.streams[0]?.outcome).toBe('failed')
  expect(result.streams[0]?.error).toContain('at maxChunks')
  expect(requests).toBe(0)
})

test('Calendar fails a missing or blank access token before any request without retrying', async () => {
  for (const accessToken of [undefined, '  ']) {
    let requests = 0
    const journal = createMemoryJournal()
    const pipeline = createGoogleCalendarPipeline({ ...fixtureConfig, accessToken })
    const result = await runIngestion(request(undefined, pipeline), { fetch: async () => { requests += 1; return Response.json({}) }, journal, destination: createMemoryDestination() })
    expect(result.streams[0]?.outcome).toBe('failed')
    expect(result.streams[0]?.error).toContain('Set GOOGLE_CALENDAR_ACCESS_TOKEN or pass accessToken.')
    expect(requests).toBe(0)
    expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)
  }
})

test('Calendar checks its configuration when a stream runs, not when the module loads or a stream is selected', async () => {
  let requests = 0
  const pipeline = createGoogleCalendarPipeline({ ...fixtureConfig, sourceId: ' ', calendarId: '' })
  const selected = selectStreams([pipeline], [])
  expect(selected).toHaveLength(1)
  const result = await runIngestion({ selected, backfill: undefined }, { fetch: async () => { requests += 1; return Response.json({}) }, journal: createMemoryJournal(), destination: createMemoryDestination() })
  expect(result.streams.every((stream) => stream.outcome === 'failed' && /at sourceId[\s\S]*at calendarId/.test(stream.error ?? ''))).toBe(true)
  expect(requests).toBe(0)
})

test('Calendar fails a malformed provider payload at once and retries only a transient response', async () => {
  const run = async (events: () => Response) => {
    const pipeline = createGoogleCalendarPipeline(fixtureConfig)
    const journal = createMemoryJournal()
    const result = await runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, { ...calendarEnv(events), retry: { retries: 2, minTimeout: 0 }, journal, destination: createMemoryDestination() })
    return { result, retries: journal.events.filter((event) => event.eventKind === 'retry_scheduled').map((event) => event.errorClass) }
  }

  let calls = 0
  const malformed = await run(() => { calls += 1; return Response.json({ items: 'not-a-list', nextSyncToken: 'sync-1' }) })
  expect(malformed.result.streams[0]?.outcome).toBe('failed')
  expect(malformed.result.streams[0]?.error).toContain('Invalid Calendar events or continuation.')
  expect(calls).toBe(1)
  expect(malformed.retries).toEqual([])

  let unavailable = true
  const flaky = await run(() => {
    if (unavailable) { unavailable = false; return new Response('busy', { status: 503 }) }
    return Response.json({ items: [{ id: 'after-outage' }], nextSyncToken: 'sync-1' })
  })
  expect(flaky.result.ok).toBe(true)
  expect(flaky.retries).toEqual(['transient'])
})

function fixturePipeline(config: GoogleCalendarReaderConfig = fixtureConfig) {
  return createGoogleCalendarPipeline(config)
}

function calendarEnv(events: (url: URL) => Response | Promise<Response>, calendar = () => 'calendar@example.com') {
  return {
    fetch: async (input: string | URL) => {
      const url = new URL(input)
      return url.pathname.endsWith('/events') ? events(url) : Response.json({ id: calendar() })
    },
    retry: { retries: 0 },
  }
}

function request(maxChunks?: number, pipeline: PipelineDefinition = fixturePipeline()) {
  const bounded = maxChunks === undefined ? pipeline : { ...pipeline, streams: pipeline.streams.map((stream) => ({ ...stream, budget: { ...stream.budget, maxChunks } })) }
  return { selected: selectStreams([bounded], []), backfill: undefined }
}

function restoredJournal(previous: ReturnType<typeof createMemoryJournal>) {
  const journal = createMemoryJournal()
  journal.events.push(...previous.events.map((event) => ({ ...event, checkpoint: event.checkpoint === undefined ? undefined : JSON.parse(JSON.stringify(event.checkpoint)) })))
  return journal
}

test('an HTTP 200 Calendar error cannot promote a replacement token or leak its body', async () => {
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const env = calendarEnv(() => Response.json({ items: [], nextSyncToken: 'original' }))
  expect((await runIngestion(request(), { ...env, journal, destination })).ok).toBe(true)
  const before = await journal.readCheckpoint('google-calendar.events')
  const denied = calendarEnv(() => Response.json({
    items: [{ id: 'partial' }], nextSyncToken: 'replacement', error: { message: 'sensitive fixture' },
  }))
  const result = await runIngestion(request(), { ...denied, journal, destination, retry: { retries: 1 } })
  expect(result.ok).toBe(false)
  expect(destination.tables.size).toBe(0)
  expect((await journal.readCheckpoint('google-calendar.events')).envelope).toEqual(before.envelope)
  expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)
  expect(JSON.stringify({ result, events: journal.events })).not.toContain('sensitive fixture')
})
