import { expect, test } from 'bun:test'
import { runIngestion, selectStreams } from '@chkit/plugin-sync'
import { createMemoryDestination, createMemoryJournal } from '@chkit/plugin-sync/testing'

import { googleMeetConfig, type GoogleMeetReaderConfig } from '../config.js'
import { createGoogleMeetPipeline } from '../pipeline.js'
import { parseMeetState, type Resource } from '../sources/resources.js'

const cutoff = new Date('2026-10-05T00:00:00Z')
const fixtureConfig = { ...googleMeetConfig, accessToken: 'fixture' }
const conference = { name: 'conferenceRecords/c1', startTime: '2026-10-02T00:00:00Z', endTime: '2026-10-04T12:00:00Z', expireTime: '2026-11-03T12:00:00Z' }
const transcript = { name: `${conference.name}/transcripts/t1`, state: 'FILE_GENERATED' }
const entry = { name: `${transcript.name}/entries/e1`, text: 'first' }
const participant = { name: `${conference.name}/participants/p1`, signedinUser: { user: 'users/u1' } }
const session = { name: `${participant.name}/participantSessions/s1`, startTime: conference.startTime }
const recording = { name: `${conference.name}/recordings/r1`, state: 'FILE_GENERATED', driveDestination: { file: 'drive-file-1' } }
const resources: readonly Resource[] = ['conferences', 'transcripts', 'transcript-entries', 'participants', 'participant-sessions', 'recordings']

test('Meet replays an unfinished discovery page and its entries under the original window', async () => {
  const urls: URL[] = []
  const env = meetEnv((url) => { urls.push(url); return fixture(url) })
  const pipeline = fixturePipeline()
  const initial = createMemoryJournal()
  const destination = createMemoryDestination()
  const first = await runIngestion(request(pipeline, 'transcript-entries', 2), { ...env, journal: initial, destination, now: () => cutoff, retry: { retries: 0 } })
  expect(first.streams[0]?.outcome).toBe('budget_exhausted')
  const checkpoint = await initial.readCheckpoint('google-meet.transcript-entries')
  expect(checkpoint.envelope?.state).toMatchObject({ window: { from: '2026-10-04T00:00:00.000Z', to: cutoff.toISOString(), phase: 'ended' } })
  expect(checkpoint.envelope?.state).not.toHaveProperty('watermark')
  expect(checkpoint.envelope?.state).not.toHaveProperty('active')
  const previous = urls.length
  const journal = restoredJournal(initial)
  const resumed = await runIngestion(request(pipeline), { ...env, journal, destination, now: () => new Date('2026-10-06T00:00:00Z'), retry: { retries: 0 } })
  expect(resumed.ok, JSON.stringify(resumed)).toBe(true)
  expect(urls[previous]?.pathname).toBe('/v2/conferenceRecords')
  expect(urls[previous]?.searchParams.get('filter')).toBe(urls[0]?.searchParams.get('filter'))
  expect(urls[previous + 1]?.pathname).toBe(`/v2/${conference.name}/transcripts`)
  expect(urls[previous + 2]?.searchParams.has('pageToken')).toBe(false)
  expect(new Set(destination.tables.get('default.google_meet_transcript_entries_raw')?.map((row) => row.id)).size).toBe(2)
  expect((await journal.readCheckpoint('google-meet.transcript-entries')).envelope?.state).toMatchObject({ watermark: cutoff.toISOString() })
})

test('Meet completes every parent on a discovery page before saving its continuation', async () => {
  const other = { ...conference, name: 'conferenceRecords/c2' }
  const urls: URL[] = []
  const env = meetEnv((url) => {
    urls.push(url)
    if (url.pathname === '/v2/conferenceRecords') return Response.json({ conferenceRecords: url.searchParams.get('filter')?.includes('IS NULL') ? [] : [conference, other] })
    return fixture(url)
  })
  const pipeline = fixturePipeline({ ...fixtureConfig, pageSize: 2 })
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'transcript-entries', 3), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).streams[0]?.outcome).toBe('budget_exhausted')
  expect((await journal.readCheckpoint('google-meet.transcript-entries')).envelope?.state).toHaveProperty('window')
  const previous = urls.length
  expect((await runIngestion(request(pipeline), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect(urls.slice(previous).some((url) => url.pathname === `/v2/${other.name}/transcripts`)).toBe(true)
  expect(new Set(destination.tables.get('default.google_meet_transcript_entries_raw')?.map((row) => row.id)).size).toBe(4)
})

test('Meet resumes at the next discovery page after completing an earlier parent', async () => {
  const other = { ...conference, name: 'conferenceRecords/c2' }
  const urls: URL[] = []
  const env = meetEnv((url) => {
    urls.push(url)
    if (url.pathname === '/v2/conferenceRecords') return Response.json(url.searchParams.get('filter')?.includes('IS NULL') ? { conferenceRecords: [] } : url.searchParams.has('pageToken')
      ? { conferenceRecords: [other] } : { conferenceRecords: [conference], nextPageToken: 'parents-next' })
    return fixture(url)
  })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'transcript-entries', 4), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).streams[0]?.outcome).toBe('budget_exhausted')
  expect((await journal.readCheckpoint('google-meet.transcript-entries')).envelope?.state).toMatchObject({ window: { pageToken: 'parents-next' } })
  const previous = urls.length
  expect((await runIngestion(request(pipeline), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect(urls[previous]?.searchParams.get('pageToken')).toBe('parents-next')
  expect(urls.slice(previous).some((url) => url.pathname.startsWith(`/v2/${conference.name}/`))).toBe(false)
  expect(new Set(destination.tables.get('default.google_meet_transcript_entries_raw')?.map((row) => row.id)).size).toBe(4)
})

test('Meet replays child rows after lost destination acknowledgement without advancing discovery', async () => {
  const env = meetEnv()
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  const failed = await runIngestion(request(pipeline), { ...env, journal, destination: {
    async insert(input) {
      await destination.insert(input)
      if (input.rows.some((row) => JSON.stringify(row.raw).includes('second'))) throw new Error('lost acknowledgement')
    },
  }, now: () => cutoff, retry: { retries: 0 } })
  expect(failed.ok).toBe(false)
  expect((await journal.readCheckpoint('google-meet.transcript-entries')).envelope?.state).toHaveProperty('window')
  expect((await journal.readCheckpoint('google-meet.transcript-entries')).envelope?.state).not.toHaveProperty('watermark')
  expect((await runIngestion(request(pipeline), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect(new Set(destination.tables.get('default.google_meet_transcript_entries_raw')?.map((row) => row.id)).size).toBe(2)
})

test('Meet replay publishes changed child content under the same raw identity', async () => {
  let changed = false
  const env = meetEnv((url) => url.pathname.endsWith('/entries') && !url.searchParams.has('pageToken')
    ? Response.json({ transcriptEntries: [{ ...entry, text: changed ? 'revised' : 'first' }], nextPageToken: 'entries-next' })
    : fixture(url))
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'transcript-entries', 2), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).streams[0]?.outcome).toBe('budget_exhausted')
  changed = true
  expect((await runIngestion(request(pipeline), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  const versions = destination.tables.get('default.google_meet_transcript_entries_raw')?.filter((row) => row.id === JSON.stringify([googleMeetConfig.sourceId, entry.name]))
  expect(versions?.map((row) => row.raw)).toEqual([
    { ...entry, conference_name: conference.name, transcript_name: transcript.name },
    { ...entry, text: 'revised', conference_name: conference.name, transcript_name: transcript.name },
  ])
})

test('Meet discovers the preceding 24 hours by end time and also includes ongoing calls', async () => {
  const urls: URL[] = []
  const ongoing = { ...conference, name: 'conferenceRecords/ongoing', endTime: undefined }
  const env = meetEnv((url) => {
    urls.push(url)
    return Response.json({ conferenceRecords: url.searchParams.get('filter')?.includes('IS NULL') ? [ongoing] : [conference] })
  })
  const pipeline = fixturePipeline()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'conferences'), { ...env, journal: createMemoryJournal(), destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect(urls.map((url) => url.searchParams.get('filter'))).toEqual([
    'end_time>="2026-10-04T00:00:00.000Z" AND end_time<="2026-10-05T00:00:00.000Z"',
    'end_time IS NULL AND start_time<="2026-10-05T00:00:00.000Z"',
  ])
  expect(urls.map((url) => url.searchParams.get('pageSize'))).toEqual(['1', '1'])
  expect(destination.tables.get('default.google_meet_conferences_raw')).toHaveLength(2)
})

test('Meet catches up from its completed watermark while rereading a 24-hour overlap', async () => {
  const filters: Array<string | null> = []
  const env = meetEnv((url) => { filters.push(url.searchParams.get('filter')); return Response.json({ conferenceRecords: [] }) })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'conferences'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect((await runIngestion(request(pipeline, 'conferences'), { ...env, journal, destination, now: () => new Date('2026-10-07T00:00:00Z'), retry: { retries: 0 } })).ok).toBe(true)
  expect(filters[2]).toBe('end_time>="2026-10-04T00:00:00.000Z" AND end_time<="2026-10-07T00:00:00.000Z"')
})

test('Meet discovers a late transcript within the lookback without a not-ready placeholder', async () => {
  let ready = false
  const env = meetEnv((url) => url.pathname.endsWith('/transcripts') && !ready ? Response.json({ transcripts: [] }) : fixture(url))
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect(destination.tables.size).toBe(0)
  ready = true
  expect((await runIngestion(request(pipeline), { ...env, journal, destination, now: () => new Date('2026-10-05T06:00:00Z'), retry: { retries: 0 } })).ok).toBe(true)
  expect(new Set(destination.tables.get('default.google_meet_transcript_entries_raw')?.map((row) => row.id)).size).toBe(2)
})

test('Meet does not retain old conference IDs after they leave discovery', async () => {
  let visible = true
  let children = 0
  const env = meetEnv((url) => {
    if (url.pathname === '/v2/conferenceRecords' && !visible) return Response.json({ conferenceRecords: [] })
    if (url.pathname.endsWith('/transcripts')) children += 1
    return fixture(url)
  })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'transcripts'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  const previous = children
  visible = false
  expect((await runIngestion(request(pipeline, 'transcripts'), { ...env, journal, destination, now: () => new Date('2026-10-06T06:00:00Z'), retry: { retries: 0 } })).ok).toBe(true)
  expect(children).toBe(previous)
  expect((await journal.readCheckpoint('google-meet.transcripts')).envelope?.state).not.toHaveProperty('pending')
})

test('Meet writes changed transcript state under one identity on later completed passes', async () => {
  let ready = false
  const env = meetEnv((url) => url.pathname.endsWith('/transcripts')
    ? Response.json({ transcripts: [{ ...transcript, state: ready ? 'FILE_GENERATED' : 'ENDED' }] })
    : fixture(url))
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'transcripts'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  ready = true
  expect((await runIngestion(request(pipeline, 'transcripts'), { ...env, journal, destination, now: () => new Date('2026-10-05T01:00:00Z'), retry: { retries: 0 } })).ok).toBe(true)
  const rows = destination.tables.get('default.google_meet_transcripts_raw')
  expect(rows?.map((row) => row.id)).toEqual([JSON.stringify([googleMeetConfig.sourceId, transcript.name]), JSON.stringify([googleMeetConfig.sourceId, transcript.name])])
  expect(rows?.map((row) => row.raw)).toEqual([
    { ...transcript, state: 'ENDED', conference_name: conference.name },
    { ...transcript, conference_name: conference.name },
  ])
})

test('Meet commits empty discovery pages and resumes their token with unchanged bounds', async () => {
  const urls: URL[] = []
  const env = meetEnv((url) => {
    urls.push(url)
    return Response.json({ conferenceRecords: [], ...(!url.searchParams.has('pageToken') && !url.searchParams.get('filter')?.includes('IS NULL') ? { nextPageToken: 'discover-next' } : {}) })
  })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'conferences', 2), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).streams[0]?.outcome).toBe('budget_exhausted')
  expect((await journal.readCheckpoint('google-meet.conferences')).envelope?.state).toMatchObject({ window: { pageToken: 'discover-next', to: cutoff.toISOString() } })
  expect((await runIngestion(request(pipeline, 'conferences'), { ...env, journal, destination, now: () => new Date('2026-10-06T00:00:00Z'), retry: { retries: 0 } })).ok).toBe(true)
  expect(urls[1]?.searchParams.get('pageToken')).toBe('discover-next')
  expect(urls[1]?.searchParams.get('filter')).toBe(urls[0]?.searchParams.get('filter'))
  expect((await journal.readCheckpoint('google-meet.conferences')).envelope?.state).toMatchObject({ watermark: cutoff.toISOString() })
  expect(destination.tables.size).toBe(0)
})

test('Meet discovery reset clears the rejected token and keeps recovery debt across fresh runs', async () => {
  const env = meetEnv((url) => url.searchParams.has('pageToken')
    ? new Response('expired page token', { status: 400 })
    : Response.json({ conferenceRecords: [], nextPageToken: 'discover-next' }))
  const pipeline = fixturePipeline()
  const initial = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'conferences', 2), { ...env, journal: initial, destination, now: () => cutoff, retry: { retries: 0 } })).streams[0]?.outcome).toBe('budget_exhausted')
  const reset = restoredJournal(initial)
  expect((await runIngestion(request(pipeline, 'conferences', 1), { ...env, journal: reset, destination, now: () => cutoff, retry: { retries: 0 } })).streams[0]?.outcome).toBe('budget_exhausted')
  const state = (await reset.readCheckpoint('google-meet.conferences')).envelope?.state
  expect(state).toMatchObject({ window: { recoveryCount: 1 } })
  expect(state).not.toHaveProperty('window.pageToken')
  const replay = restoredJournal(reset)
  expect((await runIngestion(request(pipeline, 'conferences', 1), { ...env, journal: replay, destination, now: () => cutoff, retry: { retries: 0 } })).streams[0]?.outcome).toBe('budget_exhausted')
  expect((await replay.readCheckpoint('google-meet.conferences')).envelope?.state).toMatchObject({ window: { pageToken: 'discover-next', recoveryCount: 1 } })
  const fresh = restoredJournal(replay)
  const before = await fresh.readCheckpoint('google-meet.conferences')
  const stopped = await runIngestion(request(pipeline, 'conferences'), { ...env, journal: fresh, destination, now: () => cutoff, retry: { retries: 0 } })
  expect(stopped.ok).toBe(false)
  expect(stopped.streams[0]?.error).toContain('repeatedly rejected')
  expect((await fresh.readCheckpoint('google-meet.conferences')).version).toBe(before.version)
})

test('Meet can replay an expired child cursor within its unfinished parent page', async () => {
  let rejected = false
  const env = meetEnv((url) => {
    if (url.pathname.endsWith('/entries') && url.searchParams.has('pageToken') && !rejected) {
      rejected = true
      return new Response('page token expired', { status: 400 })
    }
    return fixture(url)
  })
  const pipeline = fixturePipeline()
  const destination = createMemoryDestination()
  const result = await runIngestion(request(pipeline), { ...env, journal: createMemoryJournal(), destination, now: () => cutoff, retry: { retries: 0 } })
  expect(result.ok, JSON.stringify(result)).toBe(true)
  expect(rejected).toBe(true)
  expect(new Set(destination.tables.get('default.google_meet_transcript_entries_raw')?.map((row) => row.id)).size).toBe(2)
})

test('Meet rejects repeated child continuations without completing the parent page', async () => {
  const env = meetEnv((url) => url.pathname.endsWith('/entries') ? Response.json({ transcriptEntries: [entry], nextPageToken: 'same' }) : fixture(url))
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const result = await runIngestion(request(pipeline), { ...env, journal, destination: createMemoryDestination(), now: () => cutoff, retry: { retries: 0 } })
  expect(result.ok).toBe(false)
  expect(result.streams[0]?.error).toContain('repeated')
  expect((await journal.readCheckpoint('google-meet.transcript-entries')).envelope?.state).not.toHaveProperty('watermark')
})

test('Meet bounded backfills are isolated, skip ongoing calls, and reject changed bounds', async () => {
  const filters: Array<string | null> = []
  const env = meetEnv((url) => { filters.push(url.searchParams.get('filter')); return Response.json({ conferenceRecords: [] }) })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  const backfill = { id: 'october', from: new Date('2026-10-01T00:00:00Z'), to: new Date('2026-10-03T00:00:00Z') }
  expect((await runIngestion({ ...request(pipeline, 'conferences'), backfill }, { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect(filters).toEqual(['end_time>="2026-10-01T00:00:00.000Z" AND end_time<="2026-10-03T00:00:00.000Z"'])
  expect((await journal.readCheckpoint('google-meet.conferences')).version).toBe(0)
  const changed = await runIngestion({ ...request(pipeline, 'conferences'), backfill: { ...backfill, to: new Date('2026-10-04T00:00:00Z') } }, { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })
  expect(changed.ok).toBe(false)
  expect(changed.streams[0]?.error).toContain('backfill bounds changed')
})

test('Meet factory snapshots configuration and sends the configured access token', async () => {
  const config = { ...fixtureConfig, sourceId: 'meet.work', streamPrefix: 'meet.work', lookbackHours: 12, accessToken: 'work-token' }
  const requests: Array<{ url: URL; authorization: string | null }> = []
  const fetch = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    requests.push({ url, authorization: new Headers(init?.headers).get('Authorization') })
    return fixture(url)
  }
  const pipeline = createGoogleMeetPipeline(config)
  config.sourceId = 'changed'
  config.lookbackHours = 2
  config.accessToken = 'changed'
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'transcripts'), { fetch, journal: createMemoryJournal(), destination, now: () => cutoff })).ok).toBe(true)
  expect(requests[0]?.url.searchParams.get('filter')).toContain('2026-10-04T12:00:00.000Z')
  expect(requests.every((request) => request.authorization === 'Bearer work-token')).toBe(true)
  expect(destination.tables.get('default.google_meet_transcripts_raw')?.[0]?.id).toBe(JSON.stringify(['meet.work', transcript.name]))
})

test('Meet changed source settings fail instead of reinterpreting an existing checkpoint', async () => {
  const env = meetEnv()
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'transcripts'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  const changed = fixturePipeline({ ...fixtureConfig, lookbackHours: 12 })
  const result = await runIngestion(request(changed, 'transcripts'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })
  expect(result.ok).toBe(false)
  expect(result.streams[0]?.error).toContain('scope or format changed')
  const state = JSON.parse(JSON.stringify((await journal.readCheckpoint('google-meet.transcripts')).envelope?.state))
  expect(() => parseMeetState({ ...state, pending: [] }, googleMeetConfig)).toThrow('scope or format')
  expect(() => parseMeetState({ ...state, window: { from: '2026-10-05', to: '2026-10-04', phase: 'ended' } }, googleMeetConfig)).toThrow('bounds')
})

test('Meet failure in one resource leaves the other independent streams able to complete', async () => {
  const env = meetEnv((url) => url.pathname.endsWith('/entries') ? new Response('forbidden', { status: 403 }) : fixture(url))
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  const result = await runIngestion(request(pipeline, 'all'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })
  expect(result.ok).toBe(false)
  expect(result.streams.filter((stream) => stream.outcome === 'succeeded')).toHaveLength(5)
  expect(result.streams.find((stream) => stream.streamId.endsWith('.transcript-entries'))?.error).toContain('403')
  expect((await journal.readCheckpoint('google-meet.transcripts')).envelope?.state).toMatchObject({ watermark: cutoff.toISOString() })
})

for (const resource of resources) {
  const env = meetEnv()
  test(`Meet independently reads raw ${resource}`, async () => {
    const destination = createMemoryDestination()
    const result = await runIngestion(request(fixturePipeline(), resource), { ...env, journal: createMemoryJournal(), destination, now: () => cutoff, retry: { retries: 0 } })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    expect(result.streams).toHaveLength(1)
    expect(destination.tables.size).toBe(1)
    const rows = [...destination.tables.values()].flat()
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((row) => typeof row.id === 'string' && typeof row.raw === 'object')).toBe(true)
    if (resource === 'recordings') expect(rows[0]?.raw).toEqual({ ...recording, conference_name: conference.name })
    if (resource === 'participant-sessions') expect(rows[0]?.raw).toEqual({ ...session, conference_name: conference.name, participant_name: participant.name })
  })
}

test('Meet validates its credential and native parent paths before publishing data', async () => {
  const absent = await runIngestion(request(fixturePipeline({ ...fixtureConfig, accessToken: undefined })), { fetch: async () => { throw new Error('must not fetch') }, journal: createMemoryJournal(), destination: createMemoryDestination(), now: () => cutoff, retry: { retries: 0 } })
  expect(absent.ok).toBe(false)
  expect(absent.streams[0]?.error).toContain('Set GOOGLE_MEET_ACCESS_TOKEN or pass accessToken.')
  const env = meetEnv((url) => url.pathname.endsWith('/transcripts') ? Response.json({ transcripts: [{ name: 'conferenceRecords/other/transcripts/t1' }] }) : fixture(url))
  const destination = createMemoryDestination()
  const result = await runIngestion(request(fixturePipeline(), 'transcripts'), { ...env, journal: createMemoryJournal(), destination, now: () => cutoff, retry: { retries: 0 } })
  expect(result.ok).toBe(false)
  expect(result.streams[0]?.error).toContain('outside its requested parent')
  expect(destination.tables.size).toBe(0)
})

test('Meet checks its configuration when a stream runs, not when the module loads or a stream is selected', async () => {
  let requests = 0
  const pipeline = createGoogleMeetPipeline({ ...fixtureConfig, pageSize: 500, sourceId: ' ' })
  const selected = selectStreams([pipeline], [])
  expect(selected).toHaveLength(6)
  const result = await runIngestion({ selected, backfill: undefined }, { ...meetEnv(() => { requests += 1; return Response.json({}) }), journal: createMemoryJournal(), destination: createMemoryDestination(), now: () => cutoff })
  expect(result.streams.every((stream) => stream.outcome === 'failed' && /at sourceId[\s\S]*at pageSize/.test(stream.error ?? ''))).toBe(true)
  expect(requests).toBe(0)
})

test('Meet fails a malformed provider payload at once and retries only a transient response', async () => {
  const pipeline = fixturePipeline()
  let calls = 0
  const malformed = meetEnv((url) => { calls += 1; return url.pathname === '/v2/conferenceRecords' ? Response.json({ conferenceRecords: 'not-a-list' }) : fixture(url) })
  const journal = createMemoryJournal()
  const result = await runIngestion(request(pipeline, 'conferences'), { ...malformed, journal, destination: createMemoryDestination(), now: () => cutoff, retry: { retries: 2, minTimeout: 0 } })
  expect(result.streams[0]?.outcome).toBe('failed')
  expect(result.streams[0]?.error).toContain('Invalid Meet conferenceRecords page.')
  expect(calls).toBe(1)
  expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)

  let unavailable = true
  const flaky = meetEnv((url) => {
    if (unavailable) { unavailable = false; return new Response('busy', { status: 503 }) }
    return fixture(url)
  })
  const recovered = createMemoryJournal()
  expect((await runIngestion(request(pipeline, 'conferences'), { ...flaky, journal: recovered, destination: createMemoryDestination(), now: () => cutoff, retry: { retries: 2, minTimeout: 0 } })).ok).toBe(true)
  expect(recovered.events.filter((event) => event.eventKind === 'retry_scheduled').map((event) => event.errorClass)).toEqual(['transient'])
})

function fixturePipeline(config: GoogleMeetReaderConfig = fixtureConfig) {
  return createGoogleMeetPipeline(config)
}

function meetEnv(handler: (url: URL) => Response = fixture) {
  return { fetch: async (input: string | URL) => handler(new URL(input)) }
}

function request(pipeline: ReturnType<typeof createGoogleMeetPipeline>, resource: Resource | 'all' = 'transcript-entries', maxChunks?: number) {
  const bounded = { ...pipeline, streams: pipeline.streams.map((stream) => ({ ...stream, ...(maxChunks === undefined ? {} : { budget: { ...stream.budget, maxChunks } }) })) }
  return { selected: selectStreams([bounded], resource === 'all' ? [] : [`resource:${resource}`]), backfill: undefined }
}

function fixture(url: URL): Response {
  const path = url.pathname.slice('/v2/'.length)
  if (path === 'conferenceRecords') return Response.json({ conferenceRecords: url.searchParams.get('filter')?.includes('IS NULL') ? [] : [conference] })
  if (path.endsWith('/transcripts')) return Response.json({ transcripts: [{ ...transcript, name: `${path}/t1` }] })
  if (path.endsWith('/participants')) return Response.json({ participants: [{ ...participant, name: `${path}/p1` }] })
  if (path.endsWith('/participantSessions')) return Response.json({ participantSessions: [{ ...session, name: `${path}/s1` }] })
  if (path.endsWith('/recordings')) return Response.json({ recordings: [{ ...recording, name: `${path}/r1` }] })
  if (path.endsWith('/entries')) return Response.json(url.searchParams.has('pageToken')
    ? { transcriptEntries: [{ name: `${path}/e2`, text: 'second' }] }
    : { transcriptEntries: [{ name: `${path}/e1`, text: 'first' }], nextPageToken: 'entries-next' })
  throw new Error(`Unexpected Meet request ${url.toString()}`)
}

function restoredJournal(previous: ReturnType<typeof createMemoryJournal>) {
  const journal = createMemoryJournal()
  journal.events.push(...previous.events.map((event) => ({ ...event, checkpoint: event.checkpoint === undefined ? undefined : JSON.parse(JSON.stringify(event.checkpoint)) })))
  return journal
}

test('Meet rejects an unrepresentable computed lower bound without requests or retries', async () => {
  let requests = 0
  const pipeline = createGoogleMeetPipeline({ ...fixtureConfig, lookbackHours: 1e300 })
  const env = meetEnv(() => { requests++; return Response.json({ conferenceRecords: [] }) })
  const journal = createMemoryJournal()
  const result = await runIngestion(request(pipeline, 'conferences'), { ...env, journal, destination: createMemoryDestination(), now: () => cutoff })
  expect(result.ok).toBe(false)
  expect(result.streams[0]?.error).toContain('outside the Date range')
  expect(requests).toBe(0)
  expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)
  expect((await journal.readCheckpoint('google-meet.conferences')).version).toBe(0)
})

test('Meet accepts an explicit valid range with a huge unused lookback', async () => {
  const urls: URL[] = []
  const pipeline = createGoogleMeetPipeline({ ...fixtureConfig, lookbackHours: 1e300 })
  const env = meetEnv((url) => { urls.push(url); return Response.json({ conferenceRecords: [] }) })
  const backfill = { id: 'explicit', from: new Date('2026-09-01T00:00:00Z'), to: new Date('2026-10-01T00:00:00Z') }
  const journal = createMemoryJournal()
  const result = await runIngestion({ ...request(pipeline, 'conferences'), backfill }, { ...env, journal, destination: createMemoryDestination(), now: () => cutoff })
  expect(result.ok).toBe(true)
  expect(urls.map((url) => url.searchParams.get('filter'))).toEqual(['end_time>="2026-09-01T00:00:00.000Z" AND end_time<="2026-10-01T00:00:00.000Z"'])
  expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)
  expect((await journal.readCheckpoint('google-meet.conferences#backfill:explicit')).envelope?.state).toMatchObject({
    watermark: backfill.to.toISOString(), bounds: { from: backfill.from.toISOString(), to: backfill.to.toISOString() },
  })
  expect((await journal.readCheckpoint('google-meet.conferences')).version).toBe(0)
})

test('Meet rejects invalid backfill dates and a lookback outside the planned Date range without requests', async () => {
  let requests = 0
  const pipeline = createGoogleMeetPipeline({ ...fixtureConfig, lookbackHours: 2_400_000_000 })
  const env = meetEnv(() => { requests++; return Response.json({ conferenceRecords: [] }) })
  for (const bounds of [
    { from: new Date(Number.NaN), to: undefined },
    { from: undefined, to: new Date(Number.NaN) },
    { from: undefined, to: new Date('1900-01-01T00:00:00Z') },
  ]) {
    const journal = createMemoryJournal()
    const result = await runIngestion({ ...request(pipeline, 'conferences'), backfill: { id: 'invalid', ...bounds } }, {
      ...env, journal, destination: createMemoryDestination(), now: () => cutoff,
    })
    expect(result.ok).toBe(false)
    expect(result.streams[0]?.error).toMatch(/valid dates|outside the Date range/)
    expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)
    expect((await journal.readCheckpoint('google-meet.conferences#backfill:invalid')).version).toBe(0)
  }
  expect(requests).toBe(0)
})

test('Meet accepts an empty object as a terminal page in both discovery phases', async () => {
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  let requests = 0
  const result = await runIngestion(request(fixturePipeline(), 'conferences'), {
    ...meetEnv(() => { requests += 1; return Response.json({}) }), journal, destination, now: () => cutoff,
  })
  expect(result.ok).toBe(true)
  expect(requests).toBe(2)
  expect(destination.tables.size).toBe(0)
  expect((await journal.readCheckpoint('google-meet.conferences')).envelope?.state).toMatchObject({ watermark: cutoff.toISOString() })
})

test('Meet refuses an HTTP 200 error in place of an empty child page', async () => {
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const env = meetEnv((url) => url.pathname.endsWith('/entries')
    ? Response.json({ error: { message: 'sensitive fixture' } })
    : fixture(url))
  const result = await runIngestion(request(fixturePipeline(), 'transcript-entries'), {
    ...env, journal, destination, now: () => cutoff, retry: { retries: 1 },
  })
  expect(result.ok).toBe(false)
  expect(destination.tables.size).toBe(0)
  expect((await journal.readCheckpoint('google-meet.transcript-entries')).envelope?.state).toMatchObject({ window: { phase: 'ended' } })
  expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)
  expect(JSON.stringify({ result, events: journal.events })).not.toContain('sensitive fixture')
})
