import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import http from 'node:http'
import { type AddressInfo, getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'

import {
  type ClickHouseExecutor,
  createClickHouseExecutor,
  createStatelessClickHouseExecutor,
  formatConnectionError,
} from './index.js'
import { createHttpAgent } from './send-admission.js'

const attempt = (code: string, address: string) =>
  Object.assign(new Error(`connect ${code} ${address}:8443`), { code, syscall: 'connect', address })

describe('connect limit per address', () => {
  let server: http.Server
  let url: string
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.resume().on('end', () => {
        // The first INSERT is told its database is missing, which sends it again without one.
        const missing = new URL(req.url ?? '/', 'http://localhost').searchParams.get('database') === 'missing'
        res.writeHead(missing ? 404 : 200).end(missing ? 'Code: 81. DB::Exception: Database missing does not exist. (UNKNOWN_DATABASE)' : '')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => {
    server.close()
  })

  const config = (database: string) => ({ url, username: 'default', password: '', database })
  test.each<[string, number, () => ClickHouseExecutor]>([
    ['session', 1, () => createClickHouseExecutor(config('default'))],
    ['stateless', 1, () => createStatelessClickHouseExecutor(config('default'))],
    ['missing-database fallback', 2, () => createStatelessClickHouseExecutor(config('missing'))],
  ])('the %s client outlasts one lost packet (TCP retries after 1 s)', async (_client, connections, create) => {
    const connect = spyOn(http.Agent.prototype as unknown as { createConnection(options: unknown): unknown }, 'createConnection')
    const executor = create()
    try {
      await executor.command('CREATE TABLE t (a Int8) ENGINE = Memory')
      const limits = connect.mock.calls.map(([options]) => (options as { autoSelectFamilyAttemptTimeout?: number }).autoSelectFamilyAttemptTimeout)
      expect(limits).toEqual(Array(connections).fill(2_000))
    } finally {
      connect.mockRestore()
      await executor.close()
    }
  })

  test('cancellation keeps the runtime limit: it connects per query, within one deadline', async () => {
    const connect = spyOn(http.Agent.prototype as unknown as { createConnection(options: unknown): unknown }, 'createConnection')
    const executor = createStatelessClickHouseExecutor(config('default'))
    try {
      await executor.queryControl?.("KILL QUERY WHERE query_id = 'x' ASYNC", 5_000)
      expect(connect.mock.calls.length).toBe(1)
      expect(connect.mock.calls[0]?.[0]).not.toHaveProperty('autoSelectFamilyAttemptTimeout')
    } finally {
      connect.mockRestore()
      await executor.close()
    }
  })

  test.each(['http://x', 'https://x'])('the agent for %s has the limit, or a higher one set for the runtime', (target) => {
    const runtimeLimit = getDefaultAutoSelectFamilyAttemptTimeout()
    try {
      expect(createHttpAgent(target, {}).options).toMatchObject({ autoSelectFamilyAttemptTimeout: 2_000 })
      setDefaultAutoSelectFamilyAttemptTimeout(5_000)
      expect(createHttpAgent(target, {}).options).toMatchObject({ autoSelectFamilyAttemptTimeout: 5_000 })
    } finally {
      setDefaultAutoSelectFamilyAttemptTimeout(runtimeLimit)
    }
  })
})

describe('formatConnectionError after several addresses', () => {
  test('names what each address answered, without the addresses', () => {
    const error = Object.assign(new AggregateError([attempt('ETIMEDOUT', '10.99.0.2'), attempt('ENETUNREACH', '2001:db8::2')]), { code: 'ETIMEDOUT' })
    expect(formatConnectionError(error, 'https://x')).toBe(
      'Could not connect to ClickHouse at https://x (connection timed out: IPv4 ETIMEDOUT, IPv6 ENETUNREACH)',
    )
  })

  test('an unreachable first address still gives a message, and one shared answer is not repeated', () => {
    const unreachable = Object.assign(new AggregateError([attempt('ENETUNREACH', '2001:db8::2'), attempt('ECONNREFUSED', '10.99.0.2')]), { code: 'ENETUNREACH' })
    expect(formatConnectionError(unreachable, 'https://x')).toBe(
      'Could not connect to ClickHouse at https://x (network unreachable: IPv6 ENETUNREACH, IPv4 ECONNREFUSED)',
    )
    const refused = Object.assign(new AggregateError([attempt('ECONNREFUSED', '::1'), attempt('ECONNREFUSED', '127.0.0.1')]), { code: 'ECONNREFUSED' })
    expect(formatConnectionError(refused, 'https://x')).toBe('Could not connect to ClickHouse at https://x (connection refused)')
  })

  test('a ClickHouse exception about another server stays as it is', () => {
    const error = new Error('Poco::Exception. Code: 1000, e.code() = 0, Timeout: connect timed out: 10.255.255.1:81 (version 26.8.78.4)')
    expect(formatConnectionError(error, 'https://x')).toBeUndefined()
  })
})
