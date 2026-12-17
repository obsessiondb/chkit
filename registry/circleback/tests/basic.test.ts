import { expect, test } from 'bun:test'
import { runIngestion, selectStreams } from '@chkit/plugin-sync'
import { createMemoryDestination, createMemoryJournal } from '@chkit/plugin-sync/testing'

import { createCirclebackPipeline, circlebackPipeline } from '../index.js'
import { circlebackConfig, type CirclebackReaderConfig } from '../config.js'

const cutoff = new Date('2026-01-02T00:00:00Z')
const fixtureConfig = { ...circlebackConfig, apiKey: 'fixture' }
const resources = ['meetings', 'meeting_transcripts', 'action_items', 'people', 'companies']
const meeting = { id: 'meeting-a', name: 'Old meeting', updatedAt: '2020-01-01T00:00:00Z', notes: 'Provider notes',
  tags: [{ id: 10, name: 'Customer' }, { id: 11, name: 'Follow up' }], attendees: [{ profileId: 1 }],
  actionItems: [{ id: 252, status: 'PENDING' }], custom: { retained: true } }
const transcript = [{ speaker: null, text: 'Full transcript\nwith another line', timestamp: 0.25, custom: true }]
const pending = { id: 252, title: 'Follow up', status: 'PENDING', completedAt: null, assignee: { profileId: 1 }, meetingIds: ['meeting-a'], custom: true }
const done = { id: 253, title: 'Completed work', status: 'DONE', completedAt: '2020-01-01T00:00:00Z', assignee: null, meetingIds: [], custom: true }
const person = { id: 1, companyId: 3, firstName: 'John', lastName: 'Appleseed', email: 'john@initech.com', companyName: 'Initech', title: 'Operations', custom: true }
const personDetail = { ...person, externalLinks: [{ type: 'linkedin', objectType: 'person', url: 'https://www.linkedin.com/in/john-appleseed' }] }
const company = { domain: 'initech.com', name: 'Initech', avatarUrl: null, custom: true }
const companyDetail = { ...company, people: [person], externalLinks: [{ type: 'website', objectType: 'company', url: 'https://initech.com' }] }

type Pipeline = ReturnType<typeof createCirclebackPipeline>
type Responder = (url: URL, init: RequestInit) => Response | Promise<Response>

test('Circleback publishes five raw resources with scoped native IDs and string tag names', async () => {
  const calls: URL[] = [], env = circlebackEnv((url, init) => { calls.push(url); return fixtureResponse(url, init) }), pipeline = fixturePipeline()
  expect(circlebackPipeline.streams).toHaveLength(5)
  for (const stream of pipeline.streams) expect(stream.incremental.id).toBe('chkit.full_sync')
  expect(pipeline.streams.map((stream) => stream.id).sort()).toEqual(resources.map((resource) => `circleback.${resource}`).sort())
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const result = await runIngestion(request(pipeline), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })
  expect(result.ok, JSON.stringify(result)).toBe(true)
  const expected = {
    meetings: [{ id: rowId('meeting-a'), raw: envelope({ ...meeting, tags: ['Customer', 'Follow up'] }) }],
    meeting_transcripts: [
      { id: rowId('meeting-a'), raw: { source_id: 'circleback', kind: 'transcript', meeting_id: 'meeting-a', status: 'available', data: transcript } },
      { id: JSON.stringify(['circleback', 'meeting-a', 'availability']), raw: { source_id: 'circleback', meeting_id: 'meeting-a', kind: 'availability', status: 'available' } },
    ],
    action_items: [pending, done].map((data) => ({ id: rowId(data.id), raw: envelope(data) })),
    people: [{ id: rowId(person.id), raw: envelope(personDetail) }],
    companies: [{ id: rowId(company.domain), raw: { source_id: 'circleback', company_id: 3, data: companyDetail } }],
  }
  expect(destination.tables.size).toBe(5)
  for (const [resource, rows] of Object.entries(expected)) {
    expect(destination.tables.get(`default.circleback_${resource}_raw`)?.map(({ id, raw }) => ({ id, raw }))).toEqual(rows)
    expect((await journal.readCheckpoint(`circleback.${resource}`)).envelope).toBeUndefined()
    expect((await journal.readCheckpoint(`circleback.${resource}`)).lastSuccessSeq).toBeGreaterThan(0)
  }
  expect(calls.some((url) => url.pathname.includes('/calendar') || url.pathname.includes('/tags') || url.hostname !== 'circleback.ai')).toBe(false)
})

test('all resources run alone and reversing stream order preserves their raw observations', async () => {
  const pipeline = fixturePipeline(), combined = createMemoryDestination()
  expect((await runIngestion(request({ ...pipeline, streams: [...pipeline.streams].reverse() }),
    { ...circlebackEnv(), journal: createMemoryJournal(), destination: combined, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  for (const resource of resources) {
    const calls: URL[] = [], destination = createMemoryDestination()
    const env = circlebackEnv((url, init) => { calls.push(url); return fixtureResponse(url, init) })
    const selected = request(pipeline, resource)
    expect(selected.selected.map((entry) => entry.stream.id)).toEqual([`circleback.${resource}`])
    expect((await runIngestion(selected, { ...env, journal: createMemoryJournal(), destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
    expect(destination.tables.size).toBe(1)
    expect(destination.tables.get(`default.circleback_${resource}_raw`)?.map(({ id, raw }) => ({ id, raw })))
      .toEqual(combined.tables.get(`default.circleback_${resource}_raw`)?.map(({ id, raw }) => ({ id, raw })))
    expect(calls).toHaveLength(resource === 'meetings' ? 1 : 2)
    if (resource === 'meetings') expect(calls.map((url) => url.pathname)).toEqual(['/api/meetings'])
    if (resource === 'action_items') expect(calls.every((url) => url.pathname === '/api/action-items')).toBe(true)
    if (resource === 'companies') expect(calls.map((url) => url.pathname)).toEqual(['/api/companies', '/api/company/initech.com'])
    if (resource === 'people') expect(calls.map((url) => url.pathname)).toEqual(['/api/people', '/api/person/1'])
  }
})

test('action items enumerate both native completion statuses for anyone and follow each partition to exhaustion', async () => {
  const calls: URL[] = []
  const env = circlebackEnv((url) => {
    calls.push(url)
    expect(url.searchParams.get('assigneeType')).toBe('Anyone')
    const status = url.searchParams.get('status')
    expect(status === 'PENDING' || status === 'DONE').toBe(true)
    const item = status === 'PENDING' ? pending : done
    if (url.searchParams.has('cursor')) return Response.json([{ ...item, id: item.id + 10 }])
    return Response.json([item], { headers: { Link: `</api/action-items?assigneeType=Anyone&status=${status}&cursor=next>; rel="next"` } })
  })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'action_items'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect(calls.map((url) => [url.searchParams.get('status'), url.searchParams.get('cursor')])).toEqual([
    ['PENDING', null], ['PENDING', 'next'], ['DONE', null], ['DONE', 'next'],
  ])
  expect(destination.tables.get('default.circleback_action_items_raw')?.map((row) => row.id)).toEqual([252, 262, 253, 263].map((id) => rowId(id)))
  expect((await journal.readCheckpoint('circleback.action_items')).lastSuccessSeq).toBeGreaterThan(0)
})

test('cursor-only continuations retain ownership and completion filters and conflicting links fail visibly', async () => {
  for (const resource of ['meetings', 'action_items']) {
    const calls: URL[] = []
    const env = circlebackEnv((url) => {
      calls.push(url)
      if (resource === 'action_items' && url.searchParams.get('status') === 'PENDING') return Response.json([])
      if (url.searchParams.has('cursor')) return Response.json(resource === 'meetings' ? [meeting] : [done])
      return Response.json([], { headers: { Link: `<${url.pathname}?cursor=next>; rel="next"` } })
    })
    const pipeline = fixturePipeline()
    expect((await runIngestion(request(pipeline, resource), { ...env, journal: createMemoryJournal(), destination: createMemoryDestination(), now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
    const continued = calls.at(-1)
    expect(continued?.searchParams.get('cursor')).toBe('next')
    if (resource === 'meetings') expect(continued?.searchParams.get('ownership')).toBe('All')
    else {
      expect(continued?.searchParams.get('status')).toBe('DONE')
      expect(continued?.searchParams.get('assigneeType')).toBe('Anyone')
    }
  }
  for (const [resource, conflict] of [['meetings', 'ownership=Mine'], ['action_items', 'status=DONE'], ['action_items', 'assigneeType=Me']] satisfies [string, string][]) {
    let calls = 0
    const env = circlebackEnv((url) => {
      calls++
      return Response.json([], { headers: { Link: `<${url.pathname}?cursor=next&${conflict}>; rel="next"` } })
    })
    const pipeline = fixturePipeline()
    const journal = createMemoryJournal()
    expect((await runIngestion(request(pipeline, resource), { ...env, journal, destination: createMemoryDestination(), now: () => cutoff, retry: { retries: 0 } })).ok).toBe(false)
    expect(calls).toBe(1)
    expect((await journal.readCheckpoint(`circleback.${resource}`)).lastSuccessSeq).toBe(0)
  }
})

test('late transcripts on unchanged old meetings are revisited without running the meetings stream', async () => {
  let available = false
  const starts: string[] = [], calls: string[] = []
  const env = circlebackEnv((url) => {
    calls.push(url.pathname)
    if (url.pathname.endsWith('/transcript')) {
      if (!available) return new Response('unavailable', { status: url.pathname.includes('/meeting-a/') ? 403 : 404 })
      return Response.json(url.pathname.includes('/meeting-a/') ? transcript : [])
    }
    starts.push(url.search)
    return Response.json([meeting, { ...meeting, id: 'meeting-b' }])
  })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal(), destination = createMemoryDestination(), selected = request(pipeline, 'meeting_transcripts')
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect(destination.tables.get('default.circleback_meeting_transcripts_raw')?.map((row) => row.raw)).toEqual([
    { source_id: 'circleback', meeting_id: 'meeting-a', kind: 'availability', status: 'forbidden' },
    { source_id: 'circleback', meeting_id: 'meeting-b', kind: 'availability', status: 'not_found' },
  ])
  available = true
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => new Date('2026-01-03'), retry: { retries: 0 } })).ok).toBe(true)
  expect(starts).toEqual(['?ownership=All', '?ownership=All'])
  expect(calls.filter((path) => path.endsWith('/transcript'))).toHaveLength(4)
  expect(destination.tables.get('default.circleback_meeting_transcripts_raw')?.slice(-4).map((row) => row.raw)).toEqual([
    { source_id: 'circleback', kind: 'transcript', meeting_id: 'meeting-a', status: 'available', data: transcript },
    { source_id: 'circleback', meeting_id: 'meeting-a', kind: 'availability', status: 'available' },
    { source_id: 'circleback', kind: 'transcript', meeting_id: 'meeting-b', status: 'available', data: [] },
    { source_id: 'circleback', meeting_id: 'meeting-b', kind: 'availability', status: 'available' },
  ])
  expect((await journal.readCheckpoint('circleback.meetings')).lastSuccessSeq).toBe(0)
  expect((await journal.readCheckpoint('circleback.meeting_transcripts')).envelope).toBeUndefined()
})

test('forbidden and not-found observations preserve prior transcript content while a successful empty transcript replaces it', async () => {
  let status = 200, empty = false
  const env = circlebackEnv((url) => url.pathname === '/api/meetings' ? Response.json([meeting])
    : status === 200 ? Response.json(empty ? [] : transcript) : new Response('unavailable', { status }))
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal(), destination = createMemoryDestination(), selected = request(pipeline, 'meeting_transcripts')
  for (const nextStatus of [200, 403, 404, 200]) {
    status = nextStatus
    expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
    const snapshots = destination.tables.get('default.circleback_meeting_transcripts_raw')?.filter((row) => row.id === rowId(meeting.id)) ?? []
    expect(snapshots.at(-1)?.raw).toMatchObject({ kind: 'transcript', status: 'available', data: empty ? [] : transcript })
    if (status === 404) empty = true
  }
  const rows = destination.tables.get('default.circleback_meeting_transcripts_raw') ?? []
  expect(rows.filter((row) => row.id === rowId(meeting.id))).toHaveLength(2)
  expect(rows.filter((row) => row.id !== rowId(meeting.id)).map((row) => row.raw)).toEqual(
    ['available', 'forbidden', 'not_found', 'available'].map((status) => ({ source_id: 'circleback', meeting_id: meeting.id, kind: 'availability', status })))
  expect(new Set(rows.map((row) => row.id)).size).toBe(2)
})

test.each([[401, 'permanent'], [410, 'permanent'], [500, 'transient']] as const)('Circleback transcript preserves HTTP %i diagnostics', async (status, errorClass) => {
  const pipeline = fixturePipeline({ ...fixtureConfig, apiKey: 'sensitive-token' })
  const env = circlebackEnv((url) => url.pathname.endsWith('/transcript')
    ? new Response('sensitive-body', { status, headers: { 'RateLimit-Reset': '1' } })
    : Response.json([{ id: 'sensitive-meeting' }]))
  const journal = createMemoryJournal()
  const result = await runIngestion(request(pipeline, 'meeting_transcripts'), {
    ...env, journal, destination: createMemoryDestination(), retry: { retries: 0 },
  })
  const failure = result.streams[0]
  expect(failure).toMatchObject({ outcome: 'failed', rows: 0, chunks: 0, checkpointVersion: 0 })
  expect(failure?.error).toContain(`HTTP ${status}`)
  expect(journal.events.find((event) => event.eventKind === 'work_finished')).toMatchObject({
    workState: 'failed', errorClass, detail: { status, error: failure?.error },
  })
  expect(await journal.readCheckpoint('circleback.meeting_transcripts')).toMatchObject({ version: 0, lastSuccessSeq: 0 })
  expect(JSON.stringify({ result, events: journal.events })).not.toContain('sensitive-')
})

test('a transcript source failure leaves its full sync incomplete while all other resource streams succeed', async () => {
  let fail = true
  const transcriptCalls: string[] = []
  const env = circlebackEnv((url, init) => {
    if (url.pathname.endsWith('/transcript')) {
      transcriptCalls.push(url.pathname)
      if (fail) return new Response('unavailable', { status: 500 })
    }
    return fixtureResponse(url, init)
  })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const failed = await runIngestion(request(pipeline), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })
  expect(failed.ok).toBe(false)
  expect(failed.streams.filter((stream) => stream.outcome === 'failed').map((stream) => stream.streamId)).toEqual(['circleback.meeting_transcripts'])
  expect(destination.tables.get('default.circleback_meetings_raw')?.[0]?.raw).toEqual(envelope({ ...meeting, tags: ['Customer', 'Follow up'] }))
  expect((await journal.readCheckpoint('circleback.meeting_transcripts')).lastSuccessSeq).toBe(0)
  for (const resource of resources.filter((resource) => resource !== 'meeting_transcripts')) {
    expect((await journal.readCheckpoint(`circleback.${resource}`)).lastSuccessSeq).toBeGreaterThan(0)
  }
  fail = false
  expect((await runIngestion(request(pipeline, 'meeting_transcripts'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect(transcriptCalls).toEqual(['/api/meeting/meeting-a/transcript', '/api/meeting/meeting-a/transcript'])
})

test('a failed transcript write replays its own parent discovery before recording successful completion', async () => {
  const starts: string[] = []
  const env = circlebackEnv((url, init) => {
    if (url.pathname === '/api/meetings') starts.push(url.search)
    return fixtureResponse(url, init)
  })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal(), destination = createMemoryDestination(), selected = request(pipeline, 'meeting_transcripts')
  expect((await runIngestion(selected, { ...env, journal, destination: { insert: async () => { throw new Error('sink rejected') } }, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(false)
  expect((await journal.readCheckpoint('circleback.meeting_transcripts')).lastSuccessSeq).toBe(0)
  expect((await journal.readCheckpoint('circleback.meeting_transcripts')).envelope).toBeUndefined()
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  expect(starts).toEqual(['?ownership=All', '?ownership=All'])
  expect(destination.tables.get('default.circleback_meeting_transcripts_raw')).toHaveLength(2)
})

test('full meeting reads replay from page one after source and sink failures and retain changed observations', async () => {
  let fail = true, changed = false
  const starts: string[] = [], second = { ...meeting, id: 'meeting-b' }
  const env = circlebackEnv((url) => {
    if (url.searchParams.has('cursor')) return fail ? new Response('denied', { status: 403 }) : Response.json([second])
    starts.push(url.search)
    return Response.json([{ ...meeting, notes: changed ? 'Edited without an updatedAt change' : meeting.notes }],
      { headers: { Link: '</api/meetings?cursor=next>; rel="next"' } })
  })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal(), destination = createMemoryDestination(), selected = request(pipeline, 'meetings')
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(false)
  expect((await journal.readCheckpoint('circleback.meetings')).lastSuccessSeq).toBe(0)
  fail = false
  expect((await runIngestion(selected, { ...env, journal, destination: { insert: async () => { throw new Error('sink rejected') } }, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(false)
  expect((await journal.readCheckpoint('circleback.meetings')).lastSuccessSeq).toBe(0)
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  changed = true
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => new Date('2026-01-03'), retry: { retries: 0 } })).ok).toBe(true)
  expect(starts).toEqual(Array(4).fill('?ownership=All'))
  expect((await journal.readCheckpoint('circleback.meetings')).envelope).toBeUndefined()
  expect(destination.tables.get('default.circleback_meetings_raw')?.filter((row) => row.id === rowId('meeting-a')).map((row) => row.raw)).toEqual([
    envelope({ ...meeting, tags: ['Customer', 'Follow up'] }),
    envelope({ ...meeting, notes: 'Edited without an updatedAt change', tags: ['Customer', 'Follow up'] }),
  ])
})

test('empty full resources record completion and scan again without custom provider state', async () => {
  const calls: string[] = [], env = circlebackEnv((url) => { calls.push(url.pathname); return Response.json([]) }), pipeline = fixturePipeline()
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  for (const now of [cutoff, new Date('2026-01-03')]) {
    expect((await runIngestion(request(pipeline), { ...env, journal, destination, now: () => now, retry: { retries: 0 } })).ok).toBe(true)
  }
  expect(destination.tables.size).toBe(0)
  for (const resource of resources) {
    expect((await journal.readCheckpoint(`circleback.${resource}`)).envelope).toBeUndefined()
    expect(journal.events.filter((event) => event.namespaceId === `circleback.${resource}` && event.eventKind === 'work_finished' && event.workState === 'succeeded')).toHaveLength(2)
  }
  expect(calls.filter((path) => path === '/api/meetings')).toHaveLength(4)
  expect(calls.filter((path) => path === '/api/action-items')).toHaveLength(4)
})

test('company domains stay stable while optional native numeric IDs preserve downstream joins', async () => {
  let identified = false
  const env = circlebackEnv((url) => url.pathname === '/api/companies'
    ? Response.json([{ ...company, ...(identified ? { id: 3 } : {}) }])
    : Response.json({ ...company, externalLinks: [], people: [] }))
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal(), destination = createMemoryDestination(), selected = request(pipeline, 'companies')
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(true)
  identified = true
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => new Date('2026-01-03'), retry: { retries: 0 } })).ok).toBe(true)
  const rows = destination.tables.get('default.circleback_companies_raw') ?? []
  expect(rows.map((row) => row.id)).toEqual([rowId('initech.com'), rowId('initech.com')])
  expect(rows.map((row) => row.raw)).toEqual([
    { source_id: 'circleback', company_id: null, data: { ...company, externalLinks: [], people: [] } },
    { source_id: 'circleback', company_id: 3, data: { ...company, id: 3, externalLinks: [], people: [] } },
  ])
  expect(new Set(rows.map((row) => row.id)).size).toBe(1)
})

test('company detail failures and conflicting native IDs cannot complete or fabricate company joins', async () => {
  for (const mode of ['forbidden', 'conflicting', 'different-domain']) {
    const env = circlebackEnv((url) => {
      if (url.pathname === '/api/companies') return Response.json([{ ...company, id: 3 }])
      if (mode === 'forbidden') return new Response('denied', { status: 403 })
      return Response.json({ ...companyDetail, ...(mode === 'different-domain' ? { domain: 'other.example' } : { people: [{ ...person, companyId: 4 }] }) })
    })
    const pipeline = fixturePipeline()
    const journal = createMemoryJournal(), destination = createMemoryDestination()
    expect((await runIngestion(request(pipeline, 'companies'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })).ok).toBe(false)
    expect(destination.tables.size).toBe(0)
    expect((await journal.readCheckpoint('circleback.companies')).lastSuccessSeq).toBe(0)
  }
})

test('same-person detail retains raw external references and cannot publish a different or inaccessible person', async () => {
  for (const mode of ['denied', 'mismatched-id', 'missing-links']) {
    const calls: string[] = []
    const env = circlebackEnv((url) => {
      calls.push(url.pathname)
      if (url.pathname === '/api/people') return Response.json([person])
      if (mode === 'denied') return new Response('denied', { status: 403 })
      return Response.json({ ...personDetail, ...(mode === 'mismatched-id' ? { id: 2 } : { externalLinks: null }) })
    })
    const pipeline = fixturePipeline()
    const journal = createMemoryJournal(), destination = createMemoryDestination()
    const result = await runIngestion(request(pipeline, 'people'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })
    expect(result.ok).toBe(false)
    if (mode === 'missing-links') expect(result.streams[0]?.error).toContain('Invalid Circleback detail response.')
    expect(calls).toEqual(['/api/people', '/api/person/1'])
    expect(destination.tables.size).toBe(0)
    expect((await journal.readCheckpoint('circleback.people')).lastSuccessSeq).toBe(0)
  }
})

test('factory configuration, tokens and selected resource progress stay independent between installations', async () => {
  const config: CirclebackReaderConfig = { ...fixtureConfig, sourceId: 'circleback.team', ownership: 'Shared', apiKey: ' team-key ' }
  const calls: URL[] = []
  const env = circlebackEnv((url, init) => {
    if (new Headers(init.headers).get('authorization') !== 'Bearer team-key') return new Response('denied', { status: 403 })
    calls.push(url)
    return Response.json([meeting])
  })
  const pipeline = createCirclebackPipeline(config)
  config.sourceId = 'changed'
  config.ownership = 'Mine'
  config.apiKey = 'changed'
  const failing = createCirclebackPipeline({ ...fixtureConfig, sourceId: 'circleback.denied', apiKey: 'denied' })
  const selected = selectStreams([failing, pipeline], ['resource:meetings'])
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const result = await runIngestion({ selected, backfill: undefined }, { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })
  expect(result.streams.map((stream) => stream.outcome)).toEqual(['failed', 'succeeded'])
  expect(calls.map((url) => url.searchParams.get('ownership'))).toEqual(['Shared'])
  expect(destination.tables.get('default.circleback_meetings_raw')?.[0]?.id).toBe(rowId(meeting.id, 'circleback.team'))
  expect(destination.tables.get('default.circleback_meetings_raw')?.[0]?.raw).toEqual(envelope({ ...meeting, tags: ['Customer', 'Follow up'] }, 'circleback.team'))
  expect((await journal.readCheckpoint('circleback.denied.meetings')).lastSuccessSeq).toBe(0)
  expect((await journal.readCheckpoint('circleback.team.meetings')).lastSuccessSeq).toBeGreaterThan(0)
  const onlyTeam = selectStreams([failing, pipeline], ['stream:circleback.team.meetings'])
  expect(onlyTeam.map((entry) => entry.stream.id)).toEqual(['circleback.team.meetings'])
  expect((await journal.readCheckpoint('circleback.meetings')).lastSuccessSeq).toBe(0)
})

test('empty Link pages continue while cyclic, cross-collection, foreign and malformed next links fail permanently', async () => {
  for (const mode of ['empty-first', 'same-initial', 'cyclic', 'cross-collection', 'foreign', 'malformed', 'multiple-next']) {
    const calls: string[] = []
    let details = 0
    const env = circlebackEnv((url) => {
      if (url.pathname.startsWith('/api/person/')) { details++; return Response.json(personDetail) }
      calls.push(url.toString())
      if (mode === 'empty-first' && url.searchParams.has('cursor')) return Response.json([person])
      if (mode === 'same-initial') return Response.json([person], { headers: { Link: `<${url.toString()}>; rel="next"` } })
      const next = mode === 'foreign' ? 'https://untrusted.example/people' : mode === 'cross-collection' ? '/api/companies?cursor=next' : '/api/people?cursor=next'
      const link = mode === 'malformed' ? 'not-a-link; rel="next"' : mode === 'multiple-next' ? `<${next}>; rel="next", </api/people?cursor=another>; rel="next"` : `<${next}>; rel="next"`
      return Response.json([], { headers: { Link: link } })
    })
    const pipeline = fixturePipeline()
    const journal = createMemoryJournal(), destination = createMemoryDestination()
    const result = await runIngestion(request(pipeline, 'people'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 1, minTimeout: 0, maxTimeout: 0 } })
    expect(result.ok).toBe(mode === 'empty-first')
    expect(calls).toHaveLength(['empty-first', 'cyclic'].includes(mode) ? 2 : 1)
    expect(details).toBe(mode === 'empty-first' ? 1 : 0)
    expect(destination.tables.size).toBe(mode === 'empty-first' ? 1 : 0)
    expect((await journal.readCheckpoint('circleback.people')).lastSuccessSeq > 0).toBe(mode === 'empty-first')
    expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)
  }
})

test('malformed collections, identities, tag names and unsupported action status cannot become successful full syncs', async () => {
  for (const [resource, payload] of [
    ['meetings', { error: 'bad payload' }], ['meetings', [{ ...meeting, id: '' }]], ['meetings', [{ ...meeting, tags: [{ id: 10 }] }]],
    ['people', [{ ...person, id: 1.5 }]], ['action_items', [{ ...pending, status: 'UNKNOWN' }]],
    ['action_items', [{ ...pending, status: 'DONE' }]], ['action_items', [{ ...pending, meetingIds: null }]],
  ] satisfies [string, unknown][]) {
    let calls = 0
    const env = circlebackEnv(() => { calls++; return Response.json(payload) })
    const pipeline = fixturePipeline()
    const journal = createMemoryJournal()
    expect((await runIngestion(request(pipeline, resource), { ...env, journal, destination: createMemoryDestination(), now: () => cutoff, retry: { retries: 0 } })).ok).toBe(false)
    expect(calls).toBe(1)
    expect((await journal.readCheckpoint(`circleback.${resource}`)).lastSuccessSeq).toBe(0)
  }
})

test('HTTP200 malformed transcripts fail without publishing an availability snapshot or completing the stream', async () => {
  for (const payload of [null, { error: 'denied' }, [{ speaker: null, text: 'Words' }], [{ speaker: 3, text: 'Words', timestamp: 1 }], [{ speaker: null, text: {}, timestamp: 1 }]]) {
    let calls = 0
    const env = circlebackEnv((url) => {
      if (url.pathname === '/api/meetings') return Response.json([meeting])
      calls++
      return Response.json(payload)
    })
    const pipeline = fixturePipeline()
    const journal = createMemoryJournal(), destination = createMemoryDestination()
    const result = await runIngestion(request(pipeline, 'meeting_transcripts'), { ...env, journal, destination, now: () => cutoff, retry: { retries: 0 } })
    expect(result.ok).toBe(false)
    expect(result.streams[0]?.error).toContain('Invalid Circleback detail response.')
    expect(calls).toBe(1)
    expect(destination.tables.size).toBe(0)
    expect((await journal.readCheckpoint('circleback.meeting_transcripts')).lastSuccessSeq).toBe(0)
  }
})

test('rate exhaustion consumes exactly one executor-owned page retry and malformed JSON remains permanent', async () => {
  for (const mode of ['rate', 'malformed-json']) {
    let calls = 0
    const env = circlebackEnv((url) => {
      if (url.pathname.startsWith('/api/person/')) return Response.json(personDetail)
      calls++
      if (mode === 'malformed-json') return new Response('{', { headers: { 'Content-Type': 'application/json' } })
      return calls === 1 ? new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } }) : Response.json([person])
    })
    const pipeline = fixturePipeline()
    const journal = createMemoryJournal()
    expect((await runIngestion(request(pipeline, 'people'), { ...env, journal, destination: createMemoryDestination(), now: () => cutoff, retry: { retries: 1, minTimeout: 0, maxTimeout: 0 } })).ok).toBe(mode === 'rate')
    expect(calls).toBe(mode === 'rate' ? 2 : 1)
    expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(mode === 'rate' ? 1 : 0)
  }
})

test('Circleback checks its configuration when a stream runs, not when the module loads or a stream is selected', async () => {
  let requests = 0
  const config = { ...fixtureConfig }
  Object.assign(config, { ownership: 'Everyone' })
  const pipeline = createCirclebackPipeline(config)
  const selected = selectStreams([pipeline], [])
  expect(selected).toHaveLength(5)
  const env = circlebackEnv(() => { requests++; return Response.json([]) })
  const result = await runIngestion({ selected, backfill: undefined }, { ...env, journal: createMemoryJournal(), destination: createMemoryDestination(), now: () => cutoff })
  expect(result.streams.every((stream) => stream.outcome === 'failed' && /at ownership/.test(stream.error ?? ''))).toBe(true)
  expect(requests).toBe(0)
})

test('Circleback fails every stream before any request without an API key', async () => {
  for (const apiKey of [undefined, ' ']) {
    let requests = 0
    const env = circlebackEnv(() => { requests++; return Response.json([]) })
    const result = await runIngestion(request(fixturePipeline({ ...fixtureConfig, apiKey })), { ...env, journal: createMemoryJournal(), destination: createMemoryDestination(), now: () => cutoff, retry: { retries: 0 } })
    expect(result.streams).toHaveLength(5)
    expect(result.streams.every((stream) => stream.outcome === 'failed' && stream.error?.includes('Set CIRCLEBACK_API_KEY or pass apiKey.'))).toBe(true)
    expect(requests).toBe(0)
  }
})

test('Circleback fails a malformed provider payload at once and retries only a transient response', async () => {
  const run = async (respond: Responder) => {
    const journal = createMemoryJournal()
    const result = await runIngestion(request(fixturePipeline(), 'meetings'), { ...circlebackEnv(respond), journal, destination: createMemoryDestination(), now: () => cutoff, retry: { retries: 2, minTimeout: 0 } })
    return { result, retries: journal.events.filter((event) => event.eventKind === 'retry_scheduled').map((event) => event.errorClass) }
  }
  let calls = 0
  const malformed = await run(() => { calls += 1; return Response.json({ error: 'bad payload' }) })
  expect(malformed.result.streams[0]?.outcome).toBe('failed')
  expect(malformed.result.streams[0]?.error).toContain('Invalid Circleback collection, expected an array of resource objects.')
  expect(calls).toBe(1)
  expect(malformed.retries).toEqual([])

  let unavailable = true
  const flaky = await run((url, init) => {
    if (unavailable) { unavailable = false; return new Response('busy', { status: 503 }) }
    return fixtureResponse(url, init)
  })
  expect(flaky.result.ok).toBe(true)
  expect(flaky.retries).toEqual(['transient'])
})

function fixturePipeline(config: CirclebackReaderConfig = fixtureConfig): Pipeline {
  return createCirclebackPipeline(config)
}

function circlebackEnv(respond: Responder = fixtureResponse) {
  return { fetch: async (input: string | URL, init?: RequestInit) => respond(new URL(input), init ?? {}) }
}

function request(pipeline: Pipeline, resource?: string) {
  return { selected: selectStreams([pipeline], resource ? [`resource:${resource}`] : []).map((entry) => ({
    ...entry, stream: { ...entry.stream, batchSize: 1 },
  })), backfill: undefined }
}

function fixtureResponse(url: URL, _init: RequestInit): Response {
  if (url.pathname === '/api/meetings') return Response.json([meeting])
  if (url.pathname.endsWith('/transcript')) return Response.json(transcript)
  if (url.pathname === '/api/action-items') return Response.json(url.searchParams.get('status') === 'DONE' ? [done] : [pending])
  if (url.pathname === '/api/people') return Response.json([person])
  if (url.pathname === '/api/person/1') return Response.json(personDetail)
  if (url.pathname === '/api/companies') return Response.json([company])
  if (url.pathname === '/api/company/initech.com') return Response.json(companyDetail)
  throw new Error(`Unexpected Circleback fixture request: ${url}`)
}

function rowId(id: string | number, sourceId = 'circleback'): string { return JSON.stringify([sourceId, id]) }
function envelope(data: unknown, sourceId = 'circleback') { return { source_id: sourceId, data } }

test('Circleback honors RateLimit-Reset over HTTP, gives Retry-After precedence, and respects the retry deadline', async () => {
  for (const scenario of [
    { headers: new Headers({ 'RateLimit-Reset': '1' }), maxRetryTime: 5_000, succeeds: true, delayMs: 1000 },
    { headers: new Headers({ 'RateLimit-Reset': '3600', 'Retry-After': '0' }), maxRetryTime: 5_000, succeeds: true, delayMs: 0 },
    { headers: new Headers({ 'RateLimit-Reset': '3600', 'Retry-After': '' }), maxRetryTime: 5_000, succeeds: true, delayMs: 0 },
    { headers: new Headers({ 'RateLimit-Reset': '3600', 'Retry-After': '-1' }), maxRetryTime: 5_000, succeeds: true, delayMs: 0 },
    { headers: new Headers({ 'RateLimit-Reset': '3600', 'Retry-After': 'invalid' }), maxRetryTime: 100, succeeds: false, delayMs: undefined },
    { headers: new Headers({ 'RateLimit-Reset': '3600' }), maxRetryTime: 100, succeeds: false, delayMs: undefined },
    ...[' ', 'invalid', '-1', 'Infinity', '1e308'].map((reset) => ({
      headers: new Headers({ 'RateLimit-Reset': reset }), maxRetryTime: 5_000, succeeds: true, delayMs: undefined,
    })),
  ]) {
    const requestedAt: number[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        requestedAt.push(Date.now())
        return requestedAt.length === 1
          ? new Response('{"error":"Rate limited","code":"RATE_LIMITED"}', { status: 429, headers: scenario.headers })
          : Response.json([meeting])
      },
    })
    try {
      const journal = createMemoryJournal(), destination = createMemoryDestination()
      const env = circlebackEnv((url, init) => fetch(`http://127.0.0.1:${server.port}${url.pathname}${url.search}`, init))
      const result = await runIngestion({ selected: selectStreams([fixturePipeline()], ['resource:meetings']), backfill: undefined }, {
        ...env, journal, destination, now: () => cutoff, retry: { retries: 1, minTimeout: 0, maxTimeout: 0, maxRetryTime: scenario.maxRetryTime },
      })
      expect(result.ok).toBe(scenario.succeeds)
      expect(requestedAt).toHaveLength(scenario.succeeds ? 2 : 1)
      const retries = journal.events.filter((event) => event.eventKind === 'retry_scheduled')
      expect(retries.map((event) => event.errorClass)).toEqual(scenario.succeeds ? ['rate_limited'] : [])
      const retryAt = scenario.delayMs === undefined ? undefined : new Date(cutoff.getTime() + scenario.delayMs)
      expect(retries[0]?.retryAt).toEqual(retryAt)
      if (scenario.delayMs) expect((requestedAt[1] ?? 0) - (requestedAt[0] ?? 0)).toBeGreaterThanOrEqual(900)
      expect(destination.tables.get('default.circleback_meetings_raw')?.length ?? 0).toBe(scenario.succeeds ? 1 : 0)
    } finally {
      server.stop(true)
    }
  }
})
