import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { HttpBody, HttpClient, HttpClientRequest } from 'effect/http'
import * as Api from '../generated/attio.js'
import * as Types from '../generated/attio-types.js'
import { base, ProviderError } from '../provider.js'
import { Sync } from '@chkit/plugin-sync/effect'
import { fixture } from '../test/fixture.js'

const query = 'POST/v2/objects/{object}/records/query'
const create = 'POST/v2/objects/{object}/records'
const client = Effect.map(HttpClient.HttpClient, http =>
  Api.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(base))))
const payload = { limit: 5, offset: 0, filter: { field: 'demo' } } satisfies Types.V2ObjectsObjectRecordsQueryRequestJson
const read = Sync.requestEffect('records.query', { replay: 'safe', status: 'manual' },
  Effect.flatMap(client, api => api[query]('a/b', { payload })))

const text = {
  active_from: '2026-01-01T00:00:00Z', active_until: null, created_by_actor: {},
  attribute_type: 'text', value: 'demo', extension: true,
}
const record = {
  id: { workspace_id: 'x', object_id: 'y', record_id: 'z' },
  created_at: 'invalid date', web_url: 'invalid URI', extension: true, values: { sample: [text] },
}

test('query serializes parameters, accepts invalid formats and strips closed nested extensions', async () => {
  const io = fixture(Response.json({ data: [record] }))
  const result = await io.run(read)
  const row = Result.getOrThrow(result).data[0]
  expect(row).toMatchObject({ id: record.id, web_url: record.web_url, extension: true })
  expect(row?.values.sample?.[0]).toMatchObject({ attribute_type: 'text', value: 'demo' })
  expect(row?.values.sample?.[0]).not.toHaveProperty('extension')
  expect(io.requests[0]?.url).toBe(`${base}/v2/objects/a%2Fb/records/query`)
  expect(await io.requests[0]?.json()).toEqual(payload)
})

test('unknown attribute variants fail the entire page', async () => {
  const values = { sample: [{ ...text, attribute_type: 'future' }] }
  const io = fixture(Response.json({ data: [{ ...record, values }] }))
  expect(await io.run(read)).toMatchObject({ _tag: 'Failure', failure: { _tag: 'SchemaError' } })
})

test('mutating POST gets one attempt even for an undeclared 429', async () => {
  const io = fixture(new Response('busy', { status: 429, headers: { 'retry-after': '1' } }))
  const result = await io.run(Sync.requestEffect('records.create', { replay: 'never', status: 'manual' },
    Effect.flatMap(client, api => api[create]('demo', { payload: { data: { values: {} } } }))))
  expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'HttpClientError' } })
  expect(io.requests).toHaveLength(1)
  expect(io.retries).toEqual([])
})

const isRecords = Schema.is(Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.Struct({ record_id: Schema.String }) })),
}))

function raw(value: unknown) {
  return isRecords(value) && !('error' in value)
    ? Effect.succeed(value.data)
    : Effect.fail(new ProviderError({ reason: 'response' }))
}

const operation = Effect.flatMap(HttpClient.HttpClient, http =>
  Types.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(base)))[query]('demo', { payload }))

const handwritten = HttpClient.post(`${base}/v2/objects/demo/records/query`, { body: HttpBody.jsonUnsafe(payload) })
  .pipe(Effect.flatMap(response => response.json))

compare('operation', operation)
compare('handwritten', handwritten)

function compare<E>(name: string, request: Effect.Effect<unknown, E, HttpClient.HttpClient>) {
  const program = Sync.requestEffect('records.query', { replay: 'safe' }, request.pipe(
    Effect.mapError(() => new ProviderError({ reason: 'response' })),
    Effect.flatMap(raw),
  ))

  test(`${name} keeps nested extensions and new attribute variants without re-encoding`, async () => {
    const next = { ...text, attribute_type: 'future', payload: { newField: [1, null] } }
    const data = [{ ...record, values: { sample: [text, next] } }]
    expect(Effect.runSync(raw({ data }))).toBe(data)
    const io = fixture(Response.json({ data }))
    const result = await io.run(program)
    expect(Result.getOrThrow(result)).toEqual(data)
    expect(io.requests[0]?.url).toBe(`${base}/v2/objects/demo/records/query`)
    expect(await io.requests[0]?.json()).toEqual(payload)
  })

  test(`${name} fails closed on missing record IDs or errors in successful envelopes`, async () => {
    for (const body of [{ data: [{ id: {} }] }, { data: [record], error: 'sensitive' }]) {
      const io = fixture(Response.json(body))
      expect(await io.run(program)).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProviderError' } })
    }
  })
}
