import { expect, test } from 'bun:test'
import { Effect } from 'effect'

import { decodeResult, endpointUrl, exportQuery, query, request } from '../ui/client.js'
import { checkEntry, matches, parseLibrary } from '../ui/library.js'
import { compareColumns, readTables } from '../ui/project.js'

test('browser connections require HTTPS or local HTTP and reject credentials, parameters and fragments', () => {
  for (const url of ['http://localhost:8123', 'http://127.0.0.1:8123', 'https://example.test/clickhouse']) {
    expect(endpointUrl(url)).toEqual(new URL(url))
  }
  for (const url of [
    'file:///tmp',
    'http://localhost.example.test',
    'http://192.0.2.1',
    'https://user@example.test',
    'https://example.test/?user=admin',
    'https://example.test/#secret',
  ]) {
    expect(() => endpointUrl(url)).toThrow()
  }
})

test('incomplete or exceptional ClickHouse responses cannot become exportable successes', () => {
  const result = { meta: [{ name: 'x' }], data: [['123']], rows: 1 }
  expect(decodeResult(JSON.stringify(result), false)).toEqual(result)
  expect(decodeResult('', true).data).toEqual([])
  expect(() => decodeResult('', false)).toThrow()
  for (const change of [
    { exception: 'failed' },
    { data: [[]] },
    { rows: 2 },
    { meta: [null] },
    { data: Array(5001).fill([1]), rows: 5001 },
  ]) {
    expect(() => decodeResult(JSON.stringify({ ...result, ...change }), true)).toThrow()
  }
})

test('a read-only export is a separate, bounded POST and a large HTTP response is rejected', async () => {
  const calls: { url: string; method: string }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      calls.push({ url: req.url, method: req.method })
      if (calls.length === 1) return Response.json({ meta: [], data: [], rows: 0 })
      return new Response(new Uint8Array(calls.length === 2 ? 10 : 8 * 1024 * 1024 + 1))
    },
  })
  const c = { endpoint: server.url, database: 'default', user: 'fixture', password: 'synthetic' }
  try {
    await Effect.runPromise(query(c, 'SELECT 1', 'first'))
    expect(calls).toHaveLength(1)
    await expect(Effect.runPromise(exportQuery(c, 'SELECT 1', 'second', 'CSV', {}))).rejects.toThrow('Unsupported')
    await Effect.runPromise(exportQuery(c, 'SELECT 1', 'second', 'Avro', {}))
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      const url = new URL(call.url)
      expect(url.searchParams.get('max_result_bytes')).toBe('4194304')
      expect(url.searchParams.get('max_result_rows')).toBe('5000')
      expect(url.searchParams.get('result_overflow_mode')).toBe('throw')
      expect(url.searchParams.get('readonly')).toBe(url.searchParams.get('query_id') === 'second' ? '1' : null)
      expect(call.method).toBe('POST')
      expect(call.url).not.toContain('synthetic')
      expect(call.url).not.toContain('SELECT')
    }
    await expect(Effect.runPromise(request(c, 'SELECT 1'))).rejects.toThrow('8 MiB')
  } finally {
    server.stop(true)
  }
})

test('the library starts fresh, scopes tags and folders, and guards common secrets', () => {
  const entry = { name: 'Totals', folder: 'Reports/Daily', tags: ['Sales'], sql: 'SELECT sum(amount) FROM orders' }
  expect(parseLibrary(null)).toEqual([])
  expect(parseLibrary(JSON.stringify([entry]))).toEqual([entry])
  expect(matches(entry, 'tag:sales folder:reports/ orders')).toBe(true)
  expect(matches(entry, 'tag:sale')).toBe(false)
  expect(() => parseLibrary('{"tabs":[]}')).toThrow()
  expect(() => parseLibrary('[{"name":"bad"}]')).toThrow()
  expect(() => checkEntry(entry)).not.toThrow()
  for (const sql of [
    "SELECT 'fixture-value'",
    "CREATE USER u IDENTIFIED BY 'x'",
    "SELECT * FROM s3('example')",
    '-- Authorization',
  ]) {
    expect(() => checkEntry({ ...entry, sql }, 'fixture-value')).toThrow('credentials')
  }
  expect(() => checkEntry({ ...entry, sql: 'x'.repeat(65537) })).toThrow('65,536')
})

test('project comparison only compares tables in the selected database and never consumes SQL or project configuration', () => {
  const snapshot = JSON.stringify({
    version: 1,
    definitions: [
      {
        kind: 'table',
        database: 'default',
        name: 'events',
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'ts', type: 'Date' },
        ],
      },
      { kind: 'table', database: 'default', name: 'users', columns: [] },
      { kind: 'view', database: 'default', name: 'views' },
      { kind: 'table', database: 'other', name: 'other' },
    ],
  })
  const tables = readTables(snapshot, 'default')
  expect(tables).toHaveLength(2)
  expect(
    compareColumns(tables, [
      ['events', 'id', 'UInt8'],
      ['events', 'note', 'String'],
      ['other', 'id', 'UInt8'],
    ])
  ).toEqual([
    'events.id · snapshot UInt64 · live UInt8',
    'events.ts · snapshot Date · live missing or not visible',
    'events.note · live only · String',
    'users · missing or not visible',
  ])
  expect(() => readTables(snapshot, 'other')).toThrow('Invalid')
  expect(() => readTables('{"version":2}', 'default')).toThrow('v1')
})
