import { expect, test } from 'bun:test'
import { runIngestion, selectStreams } from '@chkit/plugin-sync'
import { createMemoryDestination, createMemoryJournal } from '@chkit/plugin-sync/testing'

import { createLinearEffectPipeline, createLinearPipeline, linearPipeline } from '../index.js'
import { linearConfig, type LinearConfig } from '../config.js'

const fixtureConfig = { ...linearConfig, apiKey: 'fixture' }
const cutoff = new Date('2026-01-02T00:00:00Z')
const readerImplementations = [['defaultFactory', createLinearPipeline], ['asyncFactory', createLinearEffectPipeline]] as const
const oneRetry = { retries: 1, minTimeout: 0, maxTimeout: 0 }
const updatedAt = '2026-01-01T12:00:00Z'
const resources = ['issues', 'comments', 'projects', 'project_updates', 'cycles', 'users', 'teams', 'issue_relations', 'issue_history']
const timestampResources = resources.slice(0, 7)
const issue = { id: 'issue-a', identifier: 'ENG-1', title: 'Archived issue', updatedAt, archivedAt: updatedAt,
  team: { id: 'team-a' }, assignee: { id: 'user-a' }, project: { id: 'project-a' }, cycle: { id: 'cycle-a' },
  custom: { retained: true }, labels: connection([{ id: 'label-a', name: 'Bug' }, { id: 'label-b', name: 'Customer' }]) }
const comment = { id: 'comment-a', body: 'Discussion', updatedAt, issueId: 'issue-a', projectUpdateId: null, user: { id: 'user-a' }, custom: ['retained'] }
const project = { id: 'project-a', name: 'Project', updatedAt, archivedAt: updatedAt, lead: { id: 'user-a' }, status: { id: 'status-a', name: 'Started' }, custom: true }
const projectUpdate = { id: 'project-update-a', body: 'Progress', updatedAt, project: { id: 'project-a' }, user: { id: 'user-a' }, custom: true }
const cycle = { id: 'cycle-a', number: 7, updatedAt, archivedAt: updatedAt, team: { id: 'team-a' }, custom: true }
const user = { id: 'user-a', name: 'Disabled user', updatedAt, active: false, organization: { id: 'organization-a' }, custom: true }
const team = { id: 'team-a', key: 'ENG', name: 'Archived team', updatedAt, archivedAt: updatedAt, custom: true }
const relation = { id: 'relation-a', type: 'blocks', updatedAt: '2020-01-01T00:00:00Z', issue: { id: 'issue-a' }, relatedIssue: { id: 'issue-b' }, custom: true }
const history = { id: 'history-a', updatedAt: '2020-01-01T00:00:00Z', issue: { id: 'issue-a' }, actorId: 'user-a', fromTitle: 'Before', toTitle: 'After', custom: true }
const expectedRows = {
  issues: { ...issue, labels: ['Bug', 'Customer'] }, comments: comment, projects: project, project_updates: projectUpdate,
  cycles: cycle, users: user, teams: team, issue_relations: relation, issue_history: history,
}

interface GraphqlRequest { query: string; variables: Record<string, unknown> }
type Responder = (body: GraphqlRequest) => Response | Promise<Response>
type Pipeline = ReturnType<typeof createLinearPipeline>

test.each(readerImplementations)('Linear exposes nine independently selectable raw resource tables with provider join identities (%s)', async (_implementation, createPipeline) => {
  const requests: GraphqlRequest[] = []
  const env = linearEnv((body) => { requests.push(body); return fixtureResponse(body) })
  const pipeline = await createPipeline(fixtureConfig)
  expect(linearPipeline.streams).toHaveLength(9)
  expect(pipeline.streams.map((stream) => stream.id).sort()).toEqual(resources.map((resource) => `linear.${resource}`).sort())
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const result = await runIngestion(request(pipeline), { ...env, journal, destination, now: () => cutoff })
  expect(result.ok, JSON.stringify(result)).toBe(true)
  expect(destination.tables.size).toBe(9)
  for (const [resource, raw] of Object.entries(expectedRows)) {
    expect(destination.tables.get(`default.linear_${resource}_raw`)?.map(({ id, raw }) => ({ id, raw }))).toEqual([{ id: raw.id, raw }])
  }
  for (const body of requests) expect(body.query).toContain('includeArchived: true')
  expect(requests.find((body) => operation(body) === 'Users')?.query).toContain('includeDisabled: true')
  expect(requests.find((body) => operation(body) === 'Comments')?.query).toContain('issueId projectUpdateId')
  expect(requests.find((body) => operation(body) === 'IssueHistory')?.query).toContain('actorId')
  const bounded = requests.filter((body) => body.variables.from !== undefined)
  expect(bounded).toHaveLength(7)
  for (const body of bounded) {
    expect(body.query).toContain('updatedAt: { gte: $from, lte: $to }')
    expect(body.query).toContain('orderBy: updatedAt')
    expect(body.variables).toEqual({ after: null, from: '1970-01-01T00:00:00.000Z', to: cutoff.toISOString() })
  }
  for (const resource of timestampResources) {
    expect((await journal.readCheckpoint(`linear.${resource}`)).envelope?.state).toEqual({ watermark: cutoff.toISOString() })
  }
  for (const resource of ['issue_relations', 'issue_history']) {
    expect((await journal.readCheckpoint(`linear.${resource}`)).envelope).toBeUndefined()
    expect((await journal.readCheckpoint(`linear.${resource}`)).lastSuccessSeq).toBeGreaterThan(0)
  }
})

test('each resource runs alone and reversing stream order preserves the same observations', async () => {
  const pipeline = fixturePipeline(), combined = createMemoryDestination()
  expect((await runIngestion(request({ ...pipeline, streams: [...pipeline.streams].reverse() }),
    { ...linearEnv(), journal: createMemoryJournal(), destination: combined, now: () => cutoff })).ok).toBe(true)
  for (const resource of resources) {
    const destination = createMemoryDestination(), calls: string[] = []
    const env = linearEnv((body) => { calls.push(operation(body)); return fixtureResponse(body) })
    const selected = request(pipeline, resource)
    expect(selected.selected.map((entry) => entry.stream.id)).toEqual([`linear.${resource}`])
    expect((await runIngestion(selected, { ...env, journal: createMemoryJournal(), destination, now: () => cutoff })).ok).toBe(true)
    expect(destination.tables.size).toBe(1)
    expect(destination.tables.get(`default.linear_${resource}_raw`)?.map(({ id, raw }) => ({ id, raw })))
      .toEqual(combined.tables.get(`default.linear_${resource}_raw`)?.map(({ id, raw }) => ({ id, raw })))
    expect(calls).toHaveLength(resource === 'issue_history' ? 2 : 1)
  }
})

test.each(readerImplementations)('Linear page adapters preserve continuations and empty terminal pages (%s)', async (_implementation, createPipeline) => {
  const afters: unknown[] = []
  const env = linearEnv((body) => {
    afters.push(body.variables.after)
    return response('comments', body.variables.after === 'next' ? [comment] : [],
      body.variables.after === null ? 'next' : body.variables.after === 'next' ? 'terminal' : null)
  })
  const destination = createMemoryDestination()
  const result = await runIngestion(request(await createPipeline(fixtureConfig), 'comments'), { ...env, journal: createMemoryJournal(), destination, now: () => cutoff })
  expect(result.streams.map((stream) => [stream.outcome, stream.chunks])).toEqual([['succeeded', 3]])
  expect(afters).toEqual([null, 'next', 'terminal'])
  expect(destination.tables.get('default.linear_comments_raw')?.map((row) => row.raw)).toEqual([comment])
})

test('comment-only edits use their own update window without discovering or depending on old issues', async () => {
  let edited = false
  const requests: GraphqlRequest[] = []
  const oldIssue = { ...issue, updatedAt: '2020-01-01T00:00:00Z' }
  const env = linearEnv((body) => {
    requests.push(body)
    if (operation(body) === 'Issues') return response('issues', edited ? [] : [oldIssue])
    if (operation(body) === 'Comments') return response('comments', [{ ...comment,
      body: edited ? 'Edited discussion on an old issue' : 'Original discussion', updatedAt: edited ? '2026-01-02T12:00:00Z' : updatedAt }])
    throw new Error(`Unexpected request: ${operation(body)}`)
  })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const initial = { ...request(pipeline), selected: request(pipeline).selected.filter((entry) => ['linear.issues', 'linear.comments'].includes(entry.stream.id)) }
  expect((await runIngestion(initial, { ...env, journal, destination, now: () => cutoff })).ok).toBe(true)
  requests.length = 0
  edited = true
  expect((await runIngestion(request(pipeline, 'comments'), { ...env, journal, destination, now: () => new Date('2026-01-03') })).ok).toBe(true)
  expect(requests.map(operation)).toEqual(['Comments'])
  expect(requests[0]?.variables).toEqual({ after: null, from: '2026-01-01T23:55:00.000Z', to: '2026-01-03T00:00:00.000Z' })
  expect((await journal.readCheckpoint('linear.issues')).envelope?.state).toEqual({ watermark: cutoff.toISOString() })
  expect((await journal.readCheckpoint('linear.comments')).envelope?.state).toEqual({ watermark: '2026-01-03T00:00:00.000Z' })
  const rows = destination.tables.get('default.linear_comments_raw') ?? []
  expect(rows).toHaveLength(2)
  expect(new Set(rows.map((row) => row.id)).size).toBe(1)
  expect(rows.at(-1)?.raw).toEqual({ ...comment, body: 'Edited discussion on an old issue', updatedAt: '2026-01-02T12:00:00Z' })
  requests.length = 0
  expect((await runIngestion(request(pipeline, 'issues'), { ...env, journal, destination, now: () => new Date('2026-01-04') })).ok).toBe(true)
  expect(requests.map(operation)).toEqual(['Issues'])
  expect(requests[0]?.variables.from).toBe('2026-01-01T23:55:00.000Z')
  expect((await journal.readCheckpoint('linear.comments')).envelope?.state).toEqual({ watermark: '2026-01-03T00:00:00.000Z' })
})

test.each(readerImplementations)('issue labels are complete string arrays across nested pages while issue pages remain independent (%s)', async (_implementation, createPipeline) => {
  const requests: GraphqlRequest[] = []
  const nextIssue = { ...issue, id: 'issue-b', labels: connection([]) }
  const env = linearEnv((body) => {
    requests.push(body)
    if (operation(body) === 'IssueLabels') return Response.json({ data: { issue: { labels: connection(
      body.variables.after === 'labels-next' ? [{ id: 'label-b', name: 'Customer' }] : [{ id: 'label-c', name: 'Urgent' }],
      body.variables.after === 'labels-next' ? 'labels-last' : null) } } })
    if (body.variables.after) return response('issues', [nextIssue])
    return response('issues', [{ ...issue, labels: connection([{ id: 'label-a', name: 'Bug' }], 'labels-next') }], 'issues-next')
  })
  const pipeline = await createPipeline(fixtureConfig)
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'issues'), { ...env, journal, destination, now: () => cutoff })).ok).toBe(true)
  expect(requests.map(operation)).toEqual(['Issues', 'IssueLabels', 'IssueLabels', 'Issues'])
  expect(requests.filter((body) => operation(body) === 'IssueLabels').map((body) => body.variables)).toEqual([
    { id: 'issue-a', after: 'labels-next' }, { id: 'issue-a', after: 'labels-last' },
  ])
  expect(requests.every((body) => !body.query.includes('comments('))).toBe(true)
  expect(destination.tables.get('default.linear_issues_raw')?.map((row) => row.raw)).toEqual([
    { ...issue, labels: ['Bug', 'Customer', 'Urgent'] }, { ...nextIssue, labels: [] },
  ])
  expect((await journal.readCheckpoint('linear.issues')).envelope?.state).toEqual({ watermark: cutoff.toISOString() })
})

test('the default Linear reader emits one completed issue per chunk even on a multi-issue page', async () => {
  const selected = selectStreams([fixturePipeline()], ['resource:issues']).map((entry) => ({
    ...entry, stream: { ...entry.stream, budget: { maxChunks: 1 } },
  }))
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const env = linearEnv(() => response('issues', [issue, { ...issue, id: 'issue-b' }]))
  const result = await runIngestion({ selected, backfill: undefined }, { ...env, journal, destination, now: () => cutoff })
  expect(result.streams[0]?.outcome).toBe('budget_exhausted')
  expect(destination.tables.get('default.linear_issues_raw')?.map((row) => row.raw)).toEqual([expectedRows.issues])
  expect((await journal.readCheckpoint('linear.issues')).envelope).toBeUndefined()
})

test.each(readerImplementations)('a labels page failure leaves the issue window uncommitted and replays from its first page (%s)', async (_implementation, createPipeline) => {
  let fail = true
  const starts: unknown[] = []
  const env = linearEnv((body) => {
    if (operation(body) === 'IssueLabels') return fail ? Response.json({ errors: [{ message: 'denied' }] })
      : Response.json({ data: { issue: { labels: connection([{ id: 'label-b', name: 'Customer' }]) } } })
    starts.push(body.variables.after)
    return response('issues', [{ ...issue, labels: connection([{ id: 'label-a', name: 'Bug' }], 'labels-next') }])
  })
  const pipeline = await createPipeline(fixtureConfig)
  const journal = createMemoryJournal(), destination = createMemoryDestination(), selected = request(pipeline, 'issues')
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff })).ok).toBe(false)
  expect((await journal.readCheckpoint('linear.issues')).envelope).toBeUndefined()
  expect(destination.tables.size).toBe(0)
  fail = false
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff })).ok).toBe(true)
  expect(starts).toEqual([null, null])
  expect(destination.tables.get('default.linear_issues_raw')?.[0]?.raw).toEqual(expectedRows.issues)
})

test('a failed comment page does not block any other resource and the next run replays its own window', async () => {
  let fail = true
  const starts: unknown[] = []
  const second = { ...comment, id: 'comment-b' }
  const env = linearEnv((body) => {
    if (operation(body) !== 'Comments') return fixtureResponse(body)
    if (body.variables.after) return fail ? new Response('denied', { status: 403 }) : response('comments', [second])
    starts.push(body.variables.after)
    return response('comments', [comment], 'comments-next')
  })
  const pipeline = fixturePipeline()
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const failed = await runIngestion(request(pipeline), { ...env, journal, destination, now: () => cutoff })
  expect(failed.ok).toBe(false)
  expect(failed.streams.filter((stream) => stream.outcome === 'failed').map((stream) => stream.streamId)).toEqual(['linear.comments'])
  expect((await journal.readCheckpoint('linear.comments')).envelope).toBeUndefined()
  for (const resource of resources.filter((resource) => resource !== 'comments')) {
    expect((await journal.readCheckpoint(`linear.${resource}`)).lastSuccessSeq).toBeGreaterThan(0)
  }
  fail = false
  expect((await runIngestion(request(pipeline, 'comments'), { ...env, journal, destination, now: () => cutoff })).ok).toBe(true)
  expect(starts).toEqual([null, null])
  expect(destination.tables.get('default.linear_comments_raw')?.map((row) => row.id)).toEqual(['comment-a', 'comment-b'])
  expect((await journal.readCheckpoint('linear.comments')).envelope?.state).toEqual({ watermark: cutoff.toISOString() })
})

test.each(readerImplementations)('rejected comment writes preserve their prior watermark and replay the unacknowledged update window (%s)', async (_implementation, createPipeline) => {
  const starts: unknown[] = []
  const env = linearEnv((body) => {
    starts.push(body.variables.from)
    return response('comments', [{ ...comment, updatedAt: body.variables.from === '1970-01-01T00:00:00.000Z' ? updatedAt : '2026-01-02T12:00:00Z' }])
  })
  const pipeline = await createPipeline(fixtureConfig)
  const journal = createMemoryJournal(), destination = createMemoryDestination(), selected = request(pipeline, 'comments')
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff })).ok).toBe(true)
  const now = () => new Date('2026-01-03')
  expect((await runIngestion(selected, { ...env, journal, destination: { insert: async () => { throw new Error('sink rejected') } }, now })).ok).toBe(false)
  expect((await journal.readCheckpoint('linear.comments')).envelope?.state).toEqual({ watermark: cutoff.toISOString() })
  expect((await runIngestion(selected, { ...env, journal, destination, now })).ok).toBe(true)
  expect(starts).toEqual(['1970-01-01T00:00:00.000Z', '2026-01-01T23:55:00.000Z', '2026-01-01T23:55:00.000Z'])
  expect((await journal.readCheckpoint('linear.comments')).envelope?.state).toEqual({ watermark: now().toISOString() })
})

test('switching Linear factories preserves the committed window and reuses the token after a lost receipt', async () => {
  const defaultFactory = fixturePipeline()
  const native = await createLinearEffectPipeline(fixtureConfig)
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  const lowerBounds: unknown[] = []
  const next = { ...comment, id: 'comment-b', updatedAt: '2026-01-02T12:00:00Z' }
  const env = linearEnv((body) => {
    lowerBounds.push(body.variables.from)
    return response('comments', [body.variables.from === '1970-01-01T00:00:00.000Z' ? comment : next])
  })
  expect((await runIngestion(request(defaultFactory, 'comments'), { ...env, journal, destination, now: () => cutoff })).ok).toBe(true)
  const before = (await journal.readCheckpoint('linear.comments')).envelope
  const now = () => new Date('2026-01-03')
  const tokens: string[] = []
  const failed = await runIngestion(request(native, 'comments'), {
    ...env, journal, now, destination: { async insert(input) {
      tokens.push(input.token)
      await destination.insert(input)
      throw new Error('destination receipt lost')
    } },
  })
  expect(failed.ok).toBe(false)
  expect((await journal.readCheckpoint('linear.comments')).envelope).toEqual(before)
  expect((await runIngestion(request(defaultFactory, 'comments'), {
    ...env, journal, now, destination: { async insert(input) {
      tokens.push(input.token)
      await destination.insert(input)
    } },
  })).ok).toBe(true)
  expect(lowerBounds).toEqual(['1970-01-01T00:00:00.000Z', '2026-01-01T23:55:00.000Z', '2026-01-01T23:55:00.000Z'])
  expect(tokens.length).toBeGreaterThan(1)
  expect(new Set(tokens).size).toBe(1)
  expect(destination.tables.get('default.linear_comments_raw')?.map((row) => row.raw)).toEqual([comment, next])
  expect((await journal.readCheckpoint('linear.comments')).envelope?.state).toEqual({ watermark: now().toISOString() })
})

test.each(readerImplementations)('empty resources complete independently and timestamp windows overlap while full resources enumerate again (%s)', async (_implementation, createPipeline) => {
  const requests: GraphqlRequest[] = []
  const env = linearEnv((body) => { requests.push(body); return emptyResponse(body) })
  const pipeline = await createPipeline(fixtureConfig)
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  for (const now of [cutoff, new Date('2026-01-03')]) {
    expect((await runIngestion(request(pipeline), { ...env, journal, destination, now: () => now })).ok).toBe(true)
  }
  expect(destination.tables.size).toBe(0)
  for (const resource of timestampResources) {
    expect((await journal.readCheckpoint(`linear.${resource}`)).envelope?.state).toEqual({ watermark: '2026-01-03T00:00:00.000Z' })
  }
  const incremental = requests.filter((body) => body.variables.from !== undefined)
  expect(incremental).toHaveLength(14)
  expect(incremental.slice(0, 7).every((body) => body.variables.from === '1970-01-01T00:00:00.000Z')).toBe(true)
  expect(incremental.slice(7).every((body) => body.variables.from === '2026-01-01T23:55:00.000Z')).toBe(true)
  for (const name of ['IssueRelations', 'IssueHistoryParents']) {
    const full = requests.filter((body) => operation(body) === name)
    expect(full).toHaveLength(2)
    expect(full.every((body) => !body.query.includes('filter:') && body.variables.from === undefined)).toBe(true)
  }
  for (const resource of ['issue_relations', 'issue_history']) {
    expect((await journal.readCheckpoint(`linear.${resource}`)).envelope).toBeUndefined()
    expect(journal.events.filter((event) => event.namespaceId === `linear.${resource}` && event.eventKind === 'work_finished' && event.workState === 'succeeded')).toHaveLength(2)
  }
})

test.each(readerImplementations)('history enumerates all old and archived issues independently and retains paginated history join identities (%s)', async (_implementation, createPipeline) => {
  const requests: GraphqlRequest[] = []
  const second = { ...history, id: 'history-b', toTitle: 'Later' }
  const third = { ...history, id: 'history-c', issue: { id: 'issue-b' } }
  const env = linearEnv((body) => {
    requests.push(body)
    if (operation(body) === 'IssueHistoryParents') return response('issues', [{ id: body.variables.after ? 'issue-b' : 'issue-a',
      updatedAt: '2020-01-01T00:00:00Z', archivedAt: '2020-01-02T00:00:00Z' }], body.variables.after ? null : 'parents-next')
    return Response.json({ data: { issue: { history: connection(body.variables.id === 'issue-b' ? [third] : body.variables.after ? [second] : [history],
      body.variables.id === 'issue-a' && !body.variables.after ? 'history-next' : null) } } })
  })
  const pipeline = await createPipeline(fixtureConfig)
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'issue_history'), { ...env, journal, destination, now: () => cutoff })).ok).toBe(true)
  expect(requests.map(operation)).toEqual(['IssueHistoryParents', 'IssueHistory', 'IssueHistory', 'IssueHistoryParents', 'IssueHistory'])
  expect(requests.every((body) => body.variables.from === undefined && !body.query.includes('filter:'))).toBe(true)
  expect(destination.tables.get('default.linear_issue_history_raw')?.map(({ id, raw }) => ({ id, raw }))).toEqual([history, second, third].map((raw) => ({ id: raw.id, raw })))
  expect((await journal.readCheckpoint('linear.issues')).lastSuccessSeq).toBe(0)
  expect((await journal.readCheckpoint('linear.issue_history')).envelope).toBeUndefined()
})

test.each(readerImplementations)('mutable relation full sync replays its first page after source and sink failures and refreshes old records (%s)', async (_implementation, createPipeline) => {
  let fail = true, changed = false
  const starts: unknown[] = []
  const second = { ...relation, id: 'relation-b' }
  const env = linearEnv((body) => {
    expect(operation(body)).toBe('IssueRelations')
    expect(body.variables.from).toBeUndefined()
    expect(body.query).not.toContain('filter:')
    if (body.variables.after) return fail ? new Response('denied', { status: 403 }) : response('issueRelations', [second])
    starts.push(body.variables.after)
    return response('issueRelations', [{ ...relation, type: changed ? 'duplicate' : relation.type }], 'relations-next')
  })
  const pipeline = await createPipeline(fixtureConfig)
  const journal = createMemoryJournal(), destination = createMemoryDestination(), selected = request(pipeline, 'issue_relations')
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff })).ok).toBe(false)
  expect((await journal.readCheckpoint('linear.issue_relations')).lastSuccessSeq).toBe(0)
  fail = false
  expect((await runIngestion(selected, { ...env, journal, destination: { insert: async () => { throw new Error('sink rejected') } }, now: () => cutoff })).ok).toBe(false)
  expect((await journal.readCheckpoint('linear.issue_relations')).lastSuccessSeq).toBe(0)
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff })).ok).toBe(true)
  changed = true
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => new Date('2026-01-03') })).ok).toBe(true)
  expect(starts).toEqual([null, null, null, null])
  expect((await journal.readCheckpoint('linear.issue_relations')).envelope).toBeUndefined()
  const rows = destination.tables.get('default.linear_issue_relations_raw') ?? []
  expect(rows.filter((row) => row.id === relation.id).map((row) => row.raw)).toEqual([relation, { ...relation, type: 'duplicate' }])
})

test.each(readerImplementations)('history failures replay all parent discovery without recording completion before every history write succeeds (%s)', async (_implementation, createPipeline) => {
  let fail = true
  const starts: unknown[] = []
  const second = { ...history, id: 'history-b', issue: { id: 'issue-b' } }
  const env = linearEnv((body) => {
    if (operation(body) === 'IssueHistoryParents') {
      starts.push(body.variables.after)
      return response('issues', [{ id: 'issue-a' }, { id: 'issue-b' }])
    }
    if (body.variables.id === 'issue-b' && fail) return new Response('denied', { status: 403 })
    return Response.json({ data: { issue: { history: connection(body.variables.id === 'issue-a' ? [history] : [second]) } } })
  })
  const pipeline = await createPipeline(fixtureConfig)
  const journal = createMemoryJournal(), destination = createMemoryDestination(), selected = request(pipeline, 'issue_history')
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff })).ok).toBe(false)
  expect((await journal.readCheckpoint('linear.issue_history')).lastSuccessSeq).toBe(0)
  expect((await journal.readCheckpoint('linear.issue_history')).envelope).toBeUndefined()
  fail = false
  expect((await runIngestion(selected, { ...env, journal, destination: { insert: async () => { throw new Error('sink rejected') } }, now: () => cutoff })).ok).toBe(false)
  expect((await journal.readCheckpoint('linear.issue_history')).lastSuccessSeq).toBe(0)
  expect((await runIngestion(selected, { ...env, journal, destination, now: () => cutoff })).ok).toBe(true)
  expect(starts).toEqual([null, null, null])
  expect((await journal.readCheckpoint('linear.issue_history')).envelope).toBeUndefined()
  expect((await journal.readCheckpoint('linear.issue_history')).lastSuccessSeq).toBeGreaterThan(0)
  expect(destination.tables.get('default.linear_issue_history_raw')?.map(({ id, raw }) => ({ id, raw }))).toEqual([history, second].map((raw) => ({ id: raw.id, raw })))
  expect((await journal.readCheckpoint('linear.issues')).lastSuccessSeq).toBe(0)
})

test('Linear binds custom date selection and isolates each installation and resource checkpoint', async () => {
  const requests: GraphqlRequest[] = []
  const config = { ...fixtureConfig, sourceId: 'linear.fixture', start: new Date('2025-01-01'), overlapMs: 60_000, apiKey: ' bound-token ' }
  const env = { fetch: async (_input: string | URL, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get('authorization')
    if (authorization === 'denied') return new Response('denied', { status: 403 })
    expect(authorization).toBe('bound-token')
    const body: GraphqlRequest = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))
    requests.push(body)
    return emptyResponse(body)
  } }
  const pipeline = createLinearPipeline(config)
  config.start.setUTCFullYear(2000)
  config.overlapMs = 3_600_000
  config.sourceId = 'mutated'
  config.apiKey = 'changed'
  expect(pipeline.streams.map((stream) => stream.id).sort()).toEqual(resources.map((resource) => `linear.fixture.${resource}`).sort())
  const failing = createLinearPipeline({ ...fixtureConfig, sourceId: 'linear.denied', apiKey: 'denied' })
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const selected = selectStreams([failing, pipeline], ['resource:comments'])
  const result = await runIngestion({ selected, backfill: undefined }, { ...env, retry: { retries: 0 }, journal, destination, now: () => cutoff })
  expect(result.streams.map((stream) => stream.outcome)).toEqual(['failed', 'succeeded'])
  expect(requests[0]?.variables).toEqual({ after: null, from: '2025-01-01T00:00:00.000Z', to: cutoff.toISOString() })
  expect((await journal.readCheckpoint('linear.denied.comments')).envelope).toBeUndefined()
  expect((await journal.readCheckpoint('linear.fixture.comments')).envelope?.state).toEqual({ watermark: cutoff.toISOString() })
  const onlyFixture = selectStreams([failing, pipeline], ['stream:linear.fixture.comments'])
  expect(onlyFixture.map((entry) => entry.stream.id)).toEqual(['linear.fixture.comments'])
  expect((await runIngestion({ selected: onlyFixture, backfill: undefined }, { ...env, journal, destination, now: () => new Date('2026-01-03') })).ok).toBe(true)
  expect(requests[1]?.variables.from).toBe('2026-01-01T23:59:00.000Z')
  expect((await journal.readCheckpoint('linear.fixture.issues')).envelope).toBeUndefined()
  expect((await journal.readCheckpoint('linear.comments')).envelope).toBeUndefined()
})

test('nullable provider comment references retain the comment ID and unmodified raw payload', async () => {
  const detached = { ...comment, issueId: null, projectUpdateId: 'project-update-a', user: null }
  const env = linearEnv(() => response('comments', [detached]))
  const pipeline = fixturePipeline()
  const destination = createMemoryDestination()
  expect((await runIngestion(request(pipeline, 'comments'), { ...env, journal: createMemoryJournal(), destination, now: () => cutoff })).ok).toBe(true)
  expect(destination.tables.get('default.linear_comments_raw')?.map(({ id, raw }) => ({ id, raw }))).toEqual([{ id: detached.id, raw: detached }])
})

test.each(readerImplementations)('GraphQL HTTP400 and HTTP200 rate exhaustion each consume exactly one page retry (%s)', async (_implementation, createPipeline) => {
  for (const status of [400, 200]) {
    let attempts = 0
    const env = linearEnv(() => ++attempts === 1
      ? Response.json({ errors: [{ message: 'rate limit', extensions: { code: 'RATELIMITED' } }] }, { status, headers: { 'Retry-After': '0' } })
      : response('comments', []))
    const pipeline = await createPipeline(fixtureConfig)
    const journal = createMemoryJournal()
    expect((await runIngestion(request(pipeline, 'comments'), { ...env, retry: oneRetry, journal, destination: createMemoryDestination(), now: () => cutoff })).ok).toBe(true)
    expect(attempts).toBe(2)
    expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled' && event.errorClass === 'rate_limited')).toHaveLength(1)
  }
})

test.each(readerImplementations)('partial GraphQL data with errors cannot write rows, retry, or complete a resource (%s)', async (_implementation, createPipeline) => {
  for (const resource of ['comments', 'issue_relations', 'issue_history']) {
    let attempts = 0
    const env = linearEnv((body) => {
      attempts++
      return Response.json({ data: operation(body) === 'IssueHistoryParents' ? { issues: connection([{ id: issue.id }]) }
        : operation(body) === 'Comments' ? { comments: connection([comment]) } : { issueRelations: connection([relation]) },
      errors: [{ message: 'Some fields were denied', extensions: { code: 'FORBIDDEN' } }] })
    })
    const pipeline = await createPipeline(fixtureConfig)
    const journal = createMemoryJournal(), destination = createMemoryDestination()
    const result = await runIngestion(request(pipeline, resource), { ...env, retry: oneRetry, journal, destination, now: () => cutoff })
    expect(result.ok).toBe(false)
    expect(JSON.stringify({ result, events: journal.events })).not.toContain('Some fields were denied')
    expect(attempts).toBe(1)
    expect(destination.tables.size).toBe(0)
    expect((await journal.readCheckpoint(`linear.${resource}`)).lastSuccessSeq).toBe(0)
    expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)
  }
})

test.each(readerImplementations)('malformed root and nested continuations fail before another request or successful checkpoint (%s)', async (_implementation, createPipeline) => {
  for (const name of ['Comments', 'IssueRelations', 'IssueLabels', 'IssueHistoryParents', 'IssueHistory']) {
    for (const endCursor of [7, ' ', null]) {
      let attempts = 0
      const env = linearEnv((body) => {
        if (operation(body) !== name) return precedingResponse(body, name)
        attempts++
        return connectionFor(body, { nodes: [], pageInfo: { hasNextPage: true, endCursor } })
      })
      const pipeline = await createPipeline(fixtureConfig)
      const resource = resourceFor(name), journal = createMemoryJournal()
      const result = await runIngestion(request(pipeline, resource), { ...env, journal, destination: createMemoryDestination(), now: () => cutoff })
      expect(result.ok, `${name}:${String(endCursor)}`).toBe(false)
      expect(attempts).toBe(1)
      expect((await journal.readCheckpoint(`linear.${resource}`)).envelope).toBeUndefined()
      expect((await journal.readCheckpoint(`linear.${resource}`)).lastSuccessSeq).toBe(0)
    }
  }
})

test.each(readerImplementations)('cyclic root and nested pagination fails permanently without replaying a whole reader (%s)', async (_implementation, createPipeline) => {
  for (const name of ['Comments', 'IssueRelations', 'IssueLabels', 'IssueHistoryParents', 'IssueHistory']) {
    const afters: unknown[] = []
    const env = linearEnv((body) => {
      if (operation(body) !== name) return precedingResponse(body, name)
      afters.push(body.variables.after)
      return connectionFor(body, connection([], body.variables.after === 'a' ? 'b' : 'a'))
    })
    const pipeline = await createPipeline(fixtureConfig)
    const resource = resourceFor(name), journal = createMemoryJournal()
    const result = await runIngestion(request(pipeline, resource), { ...env, retry: oneRetry, journal, destination: createMemoryDestination(), now: () => cutoff })
    expect(result.ok, name).toBe(false)
    expect(afters).toEqual(name === 'IssueLabels' ? ['a', 'b'] : [null, 'a', 'b'])
    expect((await journal.readCheckpoint(`linear.${resource}`)).lastSuccessSeq).toBe(0)
    expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)
  }
})

test.each(readerImplementations)('a repeated initial label cursor cannot publish the issue or retry its label read (%s)', async (_implementation, createPipeline) => {
  const afters: unknown[] = []
  const cursor = 'private-continuation'
  const env = linearEnv((body) => {
    if (operation(body) !== 'IssueLabels') return response('issues', [{ ...issue, labels: connection([], cursor) }])
    afters.push(body.variables.after)
    return connectionFor(body, connection([{ id: 'label-cyclic', name: 'Incomplete' }], cursor))
  })
  const pipeline = await createPipeline(fixtureConfig)
  const journal = createMemoryJournal(), destination = createMemoryDestination()
  const result = await runIngestion(request(pipeline, 'issues'), { ...env, retry: oneRetry, journal, destination, now: () => cutoff })

  expect(result.ok).toBe(false)
  expect(result.streams[0]?.error).toContain('repeated cursor')
  expect(afters).toEqual([cursor])
  expect(JSON.stringify({ result, events: journal.events })).not.toContain(cursor)
  expect(destination.tables.size).toBe(0)
  expect((await journal.readCheckpoint('linear.issues')).envelope).toBeUndefined()
  expect((await journal.readCheckpoint('linear.issues')).lastSuccessSeq).toBe(0)
  expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)
})

test.each(readerImplementations)('malformed connections or provider identities cannot silently complete an empty-looking window (%s)', async (_implementation, createPipeline) => {
  for (const payload of [
    { nodes: {}, pageInfo: { hasNextPage: false, endCursor: null } },
    { nodes: [], pageInfo: { hasNextPage: 'false', endCursor: null } },
    connection([{ ...comment, id: '' }]), connection([{ ...comment, updatedAt: 'invalid' }]),
    connection([{ ...comment, updatedAt: '2026-01-03T00:00:00Z' }]),
  ]) {
    let attempts = 0
    const env = linearEnv(() => { attempts++; return Response.json({ data: { comments: payload } }) })
    const pipeline = await createPipeline(fixtureConfig)
    const journal = createMemoryJournal()
    expect((await runIngestion(request(pipeline, 'comments'), { ...env, journal, destination: createMemoryDestination(), now: () => cutoff })).ok).toBe(false)
    expect(attempts).toBe(1)
    expect((await journal.readCheckpoint('linear.comments')).envelope).toBeUndefined()
  }
})

test.each(readerImplementations)('Linear rate limits honor exhausted reset headers across HTTP and GraphQL responses (%s)', async (_implementation, createPipeline) => {
  const pipeline = await createPipeline(fixtureConfig)
  for (const status of [200, 400, 429]) {
    for (const kind of ['requests', 'endpoint-requests', 'complexity']) {
      const reset = Date.now() + 60_000
      const run = await runUntilFirstRetry(pipeline, () => Response.json({ errors: [{ extensions: { code: 'RATELIMITED' } }] }, {
        status, headers: { [`x-ratelimit-${kind}-remaining`]: '0', [`x-ratelimit-${kind}-reset`]: String(reset) },
      }))
      expect(run.requests).toBe(1)
      expect(run.retries.map((retry) => retry.errorClass)).toEqual(['rate_limited'])
      expect(run.retries[0]?.delay).toBeGreaterThanOrEqual(reset - Date.now())
      expect(run.retries[0]?.delay).toBeLessThanOrEqual(60_000)
    }
  }
})

test.each(readerImplementations)('Linear HTTP429 chooses the latest exhausted reset and lets Retry-After take precedence (%s)', async (_implementation, createPipeline) => {
  const pipeline = await createPipeline(fixtureConfig)
  const reset = Date.now() + 60_000
  const headers = {
    'x-ratelimit-requests-remaining': '0', 'x-ratelimit-requests-reset': String(reset - 30_000),
    'x-ratelimit-endpoint-requests-remaining': '0', 'x-ratelimit-endpoint-requests-reset': String(reset),
    'x-ratelimit-complexity-remaining': '1', 'x-ratelimit-complexity-reset': String(reset + 60_000),
  }
  const latest = await runUntilFirstRetry(pipeline, () => new Response('Too many requests', { status: 429, headers }))
  expect(latest.retries.map((retry) => retry.errorClass)).toEqual(['rate_limited'])
  expect(latest.retries[0]?.delay).toBeGreaterThanOrEqual(reset - Date.now())
  expect(latest.retries[0]?.delay).toBeLessThanOrEqual(60_000)
  expect((await runUntilFirstRetry(pipeline, () => new Response('', {
    status: 429, headers: { ...headers, 'Retry-After': '0' },
  }))).retries).toEqual([{ errorClass: 'rate_limited', delay: 0 }])
  for (const resetHeader of ['', 'garbage', '0', '-1']) {
    expect((await runUntilFirstRetry(pipeline, () => new Response('', {
      status: 429, headers: { 'x-ratelimit-requests-remaining': '0', 'x-ratelimit-requests-reset': resetHeader },
    }))).retries).toEqual([{ errorClass: 'rate_limited', delay: undefined }])
  }
  expect(await runUntilFirstRetry(pipeline, () => Response.json({ errors: [{ extensions: { code: 'FORBIDDEN' } }] }, {
    status: 400, headers,
  }))).toEqual({ outcome: 'failed', requests: 1, retries: [] })
})

test.each(readerImplementations)('Linear HTTP429 reset delay is applied by the executor to exactly one page retry (%s)', async (_implementation, createPipeline) => {
  let requests = 0, reset = 0, retriedAt = 0
  const server = Bun.serve({ port: 0, fetch: () => {
    requests++
    if (requests === 1) {
      reset = Date.now() + 100
      return new Response('Too many requests', { status: 429, headers: {
        'x-ratelimit-requests-remaining': '0', 'x-ratelimit-requests-reset': String(reset),
      } })
    }
    retriedAt = Date.now()
    return response('comments', [comment])
  } })
  try {
    const env = { fetch: (_input: string | URL, init?: RequestInit) => fetch(`http://127.0.0.1:${server.port}/graphql`, init) }
    const journal = createMemoryJournal(), destination = createMemoryDestination()
    expect((await runIngestion(request(await createPipeline(fixtureConfig), 'comments'), { ...env, retry: oneRetry, journal, destination, now: () => cutoff })).ok).toBe(true)
    expect(requests).toBe(2)
    expect(retriedAt).toBeGreaterThanOrEqual(reset - 5)
    expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled' && event.errorClass === 'rate_limited')).toHaveLength(1)
    expect(destination.tables.get('default.linear_comments_raw')).toHaveLength(1)
    expect((await journal.readCheckpoint('linear.comments')).envelope?.state).toEqual({ watermark: cutoff.toISOString() })
  } finally {
    await server.stop(true)
  }
})

test.each(readerImplementations)('Linear checks its configuration when a stream runs, not when the module loads or a stream is selected (%s)', async (_implementation, createPipeline) => {
  let requests = 0
  const pipeline = await createPipeline({ ...fixtureConfig, overlapMs: 1.5 })
  const selected = selectStreams([pipeline], [])
  expect(selected).toHaveLength(9)
  const env = linearEnv(() => { requests += 1; return Response.json({}) })
  const result = await runIngestion({ selected, backfill: undefined }, { ...env, journal: createMemoryJournal(), destination: createMemoryDestination(), now: () => cutoff })
  expect(result.streams.every((stream) => stream.outcome === 'failed' && /at overlapMs/.test(stream.error ?? ''))).toBe(true)
  expect(requests).toBe(0)
})

test.each(readerImplementations)('Linear fails every stream before any request when the API key is missing (%s)', async (_implementation, createPipeline) => {
  let requests = 0
  const pipeline = await createPipeline({ ...fixtureConfig, apiKey: undefined })
  const env = linearEnv(() => { requests += 1; return Response.json({}) })
  const result = await runIngestion(request(pipeline), { ...env, journal: createMemoryJournal(), destination: createMemoryDestination(), now: () => cutoff })
  expect(result.streams).toHaveLength(9)
  expect(result.streams.every((stream) => stream.outcome === 'failed' && stream.error?.includes('Set LINEAR_API_KEY or pass apiKey.'))).toBe(true)
  expect(requests).toBe(0)
})

test.each(readerImplementations)('Linear fails a malformed provider payload at once and retries only a transient response (%s)', async (_implementation, createPipeline) => {
  const retry = { retries: 2, minTimeout: 0, maxTimeout: 0 }
  let calls = 0
  const malformed = linearEnv(() => {
    calls += 1
    return Response.json({ data: { comments: { nodes: 'not-a-list', pageInfo: { hasNextPage: false, endCursor: null } } } })
  })
  const journal = createMemoryJournal()
  const result = await runIngestion(request(await createPipeline(fixtureConfig), 'comments'), { ...malformed, retry, journal, destination: createMemoryDestination(), now: () => cutoff })
  expect(result.streams[0]?.outcome).toBe('failed')
  expect(result.streams[0]?.error).toContain('Invalid Linear connection nodes or pageInfo.')
  expect(calls).toBe(1)
  expect(journal.events.filter((event) => event.eventKind === 'retry_scheduled')).toHaveLength(0)

  let unavailable = true
  const flaky = linearEnv((body) => {
    if (unavailable) { unavailable = false; return new Response('busy', { status: 503 }) }
    return fixtureResponse(body)
  })
  const recovered = createMemoryJournal()
  expect((await runIngestion(request(await createPipeline(fixtureConfig), 'comments'), { ...flaky, retry, journal: recovered, destination: createMemoryDestination(), now: () => cutoff })).ok).toBe(true)
  expect(recovered.events.filter((event) => event.eventKind === 'retry_scheduled').map((event) => event.errorClass)).toEqual(['transient'])
})

function fixturePipeline(config: LinearConfig = fixtureConfig): Pipeline {
  return createLinearPipeline(config)
}

function linearEnv(respond: Responder = fixtureResponse) {
  return { fetch: async (_input: string | URL, init?: RequestInit) => respond(JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))), retry: { retries: 0 } }
}

function request(pipeline: Pipeline, resource?: string) {
  return { selected: selectStreams([pipeline], resource ? [`resource:${resource}`] : []).map((entry) => ({
    ...entry, stream: { ...entry.stream, batchSize: 1 },
  })), backfill: undefined }
}

async function runUntilFirstRetry(pipeline: Pipeline, respond: Responder) {
  let requests = 0
  const journal = createMemoryJournal(), cancel = new AbortController()
  const result = await runIngestion(request(pipeline, 'comments'), {
    ...linearEnv((body) => { requests++; return respond(body) }), retry: { retries: 1 }, signal: cancel.signal,
    journal: { ...journal, append: async (events) => {
      await journal.append(events)
      if (events.some((event) => event.eventKind === 'retry_scheduled')) setTimeout(() => cancel.abort())
    } },
    destination: createMemoryDestination(), now: () => cutoff,
  })
  const retries = journal.events.filter((event) => event.eventKind === 'retry_scheduled').map((event) => ({
    errorClass: event.errorClass, delay: event.retryAt && event.retryAt.getTime() - cutoff.getTime(),
  }))
  return { outcome: result.streams[0]?.outcome, requests, retries }
}

function operation(body: GraphqlRequest): string {
  const name = /query\s+(\w+)/.exec(body.query)?.[1]
  if (!name) throw new Error('Fixture received an unnamed GraphQL operation.')
  return name
}

function fixtureResponse(body: GraphqlRequest): Response {
  switch (operation(body)) {
    case 'Issues': return response('issues', [issue])
    case 'Comments': return response('comments', [comment])
    case 'Projects': return response('projects', [project])
    case 'ProjectUpdates': return response('projectUpdates', [projectUpdate])
    case 'Cycles': return response('cycles', [cycle])
    case 'Users': return response('users', [user])
    case 'Teams': return response('teams', [team])
    case 'IssueRelations': return response('issueRelations', [relation])
    case 'IssueHistoryParents': return response('issues', [{ id: issue.id, updatedAt: '2020-01-01T00:00:00Z' }])
    case 'IssueHistory': return Response.json({ data: { issue: { history: connection([history]) } } })
    default: throw new Error(`Unexpected Linear fixture operation: ${operation(body)}`)
  }
}

function connection(items: readonly unknown[], next: string | null = null) {
  return { nodes: items, pageInfo: { hasNextPage: next !== null, endCursor: next } }
}

function response(root: string, items: readonly unknown[], next: string | null = null): Response {
  return Response.json({ data: { [root]: connection(items, next) } })
}

function emptyResponse(body: GraphqlRequest): Response {
  return connectionFor(body, connection([]))
}

function connectionFor(body: GraphqlRequest, page: unknown): Response {
  const roots: Record<string, string> = { Issues: 'issues', Comments: 'comments', Projects: 'projects', ProjectUpdates: 'projectUpdates',
    Cycles: 'cycles', Users: 'users', Teams: 'teams', IssueRelations: 'issueRelations', IssueHistoryParents: 'issues' }
  const root = roots[operation(body)]
  if (root) return Response.json({ data: { [root]: page } })
  if (operation(body) === 'IssueLabels') return Response.json({ data: { issue: { labels: page } } })
  if (operation(body) === 'IssueHistory') return Response.json({ data: { issue: { history: page } } })
  throw new Error(`Unexpected Linear fixture operation: ${operation(body)}`)
}

function resourceFor(name: string): string {
  return name === 'Comments' ? 'comments' : name === 'IssueRelations' ? 'issue_relations' : name === 'IssueLabels' ? 'issues' : 'issue_history'
}

function precedingResponse(body: GraphqlRequest, target: string): Response {
  if (target === 'IssueLabels') return response('issues', [{ ...issue, labels: connection([], 'a') }])
  return fixtureResponse(body)
}
