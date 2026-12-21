import { expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'

import { environmentConnection, launchConnection } from '../launch.js'
import { workbenchServer } from '../server.js'

const fields = {
  endpoint: 'https://fixture.invalid:8443/path',
  database: 'events',
  user: 'reader',
  password: randomUUID(),
}
const assets = { page: Buffer.from('page'), style: Buffer.from('style'), bundle: Buffer.from('bundle') }

test('a URL takes precedence and only ClickHouse fields reach the browser', () => {
  expect(
    environmentConnection({
      CLICKHOUSE_URL: ` ${fields.endpoint} `,
      CLICKHOUSE_HOST: 'ignored.invalid',
      CLICKHOUSE_USER: ` ${fields.user} `,
      CLICKHOUSE_DB: ` ${fields.database} `,
      CLICKHOUSE_PASSWORD: fields.password,
      OTHER_SECRET: randomUUID(),
    })
  ).toEqual(fields)
  expect(
    environmentConnection({
      CLICKHOUSE_URL: ' ',
      CLICKHOUSE_HOST: ' db.invalid:8443 ',
      CLICKHOUSE_USER: '',
      CLICKHOUSE_DB: ' ',
    })
  ).toEqual({ endpoint: 'https://db.invalid:8443/', database: 'default', user: 'default', password: '' })
  expect(
    environmentConnection({ CLICKHOUSE_URL: 'http://localhost:8123', CLICKHOUSE_PASSWORD: '' })?.endpoint
  ).toBe('http://localhost:8123/')
  expect(environmentConnection({})).toBeUndefined()
  expect(
    environmentConnection({ CLICKHOUSE_PASSWORD: fields.password, CLICKHOUSE_DB: 'demo' })
  ).toBeUndefined()
})

test('unsafe targets never fall back to another host or appear in diagnostics', () => {
  for (const url of [
    'http://db.invalid',
    'http://localhost.invalid',
    'https://reader@db.invalid',
    `https://db.invalid/?password=${fields.password}`,
    `https://db.invalid/#${fields.password}`,
    'https://',
    'https:db.invalid',
    'not a URL',
  ]) {
    expect(() => environmentConnection({ CLICKHOUSE_URL: url, CLICKHOUSE_HOST: 'fallback.invalid' })).toThrow(
      /^Invalid CLICKHOUSE_URL or CLICKHOUSE_HOST\. Use HTTPS or local HTTP without credentials or parameters\.$/
    )
  }
  for (const host of [
    'http://example.invalid',
    'reader@db.invalid',
    'db.invalid/path',
    'db.invalid?user=reader',
  ]) {
    expect(() => environmentConnection({ CLICKHOUSE_HOST: host })).toThrow('Invalid CLICKHOUSE_URL')
  }
})

test('the launch expires even before a delayed timeout callback runs', () => {
  using warning = spyOn(console, 'error').mockImplementation(() => {})
  let now = 0
  let authorization = ''
  const claim = launchConnection(
    'http://127.0.0.1:1234',
    fields,
    (url) => {
      authorization = bearer(url)
    },
    () => now
  )
  now = 30_000
  expect(claim(authorization)).toBeUndefined()
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('expired'))
})

test('a failed browser opener revokes the launch immediately', () => {
  using warning = spyOn(console, 'error').mockImplementation(() => {})
  let authorization = ''
  const claim = launchConnection('http://127.0.0.1:1234', fields, (url, failed) => {
    authorization = bearer(url)
    failed()
  })
  expect(claim(authorization)).toBeUndefined()
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('connect manually'))
  const diagnostic = JSON.stringify(warning.mock.calls)
  expect(diagnostic.includes(authorization.slice('Bearer '.length))).toBe(false)
  expect(diagnostic.includes(fields.password)).toBe(false)
})

test('manual mode never opens a browser or serves credentials', async () => {
  let opened = false
  const server = workbenchServer(assets, undefined, () => {
    opened = true
  })
  try {
    const origin = await listen(server)
    expect(opened).toBe(false)
    const response = await fetch(`${origin}/connection`, { method: 'POST', headers: { origin } })
    expect(response.status).toBe(403)
    expect(await response.text()).toBe('')
  } finally {
    server.close()
  }
})

test('only one exact-origin, authorized POST can claim a launch, even with concurrent requests', async () => {
  let launch = ''
  const server = workbenchServer(assets, fields, (url) => {
    launch = url
  })
  try {
    const origin = await listen(server)
    expect(new URL(launch).origin).toBe(origin)
    expect(launch.includes(fields.password)).toBe(false)
    const authorization = bearer(launch)
    const url = `${origin}/connection`
    const headers = { origin, authorization }
    const denied: RequestInit[] = [
      { method: 'GET', headers },
      { method: 'OPTIONS', headers },
      { method: 'POST', headers: { authorization } },
      { method: 'POST', headers: { ...headers, origin: 'https://other.invalid' } },
      { method: 'POST', headers: { ...headers, host: 'other.invalid' } },
      { method: 'POST', headers: { origin } },
      { method: 'POST', headers: { origin, authorization: `Bearer ${'0'.repeat(64)}` } },
    ]
    for (const request of denied) {
      const response = await fetch(url, request)
      expect(response.status).toBe(request.method === 'POST' ? 403 : 405)
      expect(response.headers.has('access-control-allow-origin')).toBe(false)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.text()).toBe('')
    }
    const claim = () => fetch(url, { method: 'POST', headers })
    const responses = await Promise.all([claim(), claim()])
    expect(responses.map((response) => response.status).sort()).toEqual([200, 403])
    const success = responses.find((response) => response.ok)
    expect(success?.headers.get('cache-control')).toBe('no-store')
    expect(success?.headers.has('access-control-allow-origin')).toBe(false)
    expect(await success?.json()).toEqual(fields)
    expect((await claim()).status).toBe(403)
  } finally {
    server.close()
  }
})

function bearer(launch: string) {
  const match = /^#launch=([a-f0-9]{64})$/.exec(new URL(launch).hash)
  if (!match) throw new Error('Missing launch capability')
  return `Bearer ${match[1]}`
}

async function listen(server: ReturnType<typeof workbenchServer>) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected loopback server')
  return `http://127.0.0.1:${address.port}`
}
