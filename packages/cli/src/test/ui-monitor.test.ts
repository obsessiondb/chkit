import { expect, test } from 'bun:test'
import { Effect } from 'effect'

import { cancelRun, telemetry } from '../ui/monitor.js'

const id = '81c951cf-a40a-49ab-af5e-2b35cb44001b'
const receipt = ['kill_status', 'query_id', 'user']

test('progress and logs use the authenticated user and initial query ID without requesting SQL or exception text', async () => {
  const fixture = monitorFixture(result(['elapsed']), result(['type']))
  try {
    await Effect.runPromise(telemetry(fixture.connection, id, undefined, 'progress'))
    await Effect.runPromise(telemetry(fixture.connection, id, 'cluster-1', 'logs'))
    const [local, replicated] = fixture.calls
    expect(local?.sql).toContain('FROM system.processes')
    expect(local?.url.searchParams.has('param_cluster')).toBe(false)
    expect(replicated?.sql).toContain('clusterAllReplicas({cluster:String}, system.query_log)')
    expect(replicated?.sql).not.toMatch(/\b(query|exception|stack_trace|formatted_query)\b/)
    expect(replicated?.url.searchParams.get('param_cluster')).toBe('cluster-1')
    expect(replicated?.url.searchParams.get('skip_unavailable_shards')).toBe('0')
    for (const { sql, url } of fixture.calls) {
      expect(sql).toContain('query_id = {target:String} AND is_initial_query = 1 AND user = {actor:String}')
      expect(url.searchParams.get('param_actor')).toBe('default')
      expect(url.searchParams.get('param_target')).toBe(id)
      expect(url.searchParams.has('query_id')).toBe(false)
      expect(url.searchParams.get('max_execution_time')).toBe('5')
    }
  } finally {
    fixture.stop()
  }
})

test('cancellation needs an exact finished receipt for this ID and never retries KILL', async () => {
  const fixture = monitorFixture(
    result(receipt, ['finished', id, 'default']),
    result(receipt, ['waiting', id, 'finished']),
    result(receipt, ['finished', 'another-id', 'default']),
    result(receipt, ['finished', id, 'other-user']),
    result(receipt)
  )
  try {
    const cancel = () => Effect.runPromise(cancelRun(fixture.connection, id, undefined))
    expect(await cancel()).toBe(true)
    await expect(cancel()).rejects.toThrow('No cancellation receipt')
    await expect(cancel()).rejects.toThrow('No cancellation receipt')
    await expect(cancel()).rejects.toThrow('No cancellation receipt')
    await expect(cancel()).rejects.toThrow('No cancellation receipt')
    expect(fixture.calls).toHaveLength(5)
    for (const { sql, url } of fixture.calls) {
      expect(sql).toBe(
        'KILL QUERY WHERE query_id = {target:String} AND is_initial_query = 1 AND user = {actor:String} SYNC FORMAT JSONCompactStrings'
      )
      expect(url.searchParams.get('param_target')).toBe(id)
    }
  } finally {
    fixture.stop()
  }
})

test('a distributed DDL acknowledgement is not proof of cancellation', async () => {
  const ack = result(['host', 'status'], ['replica', '0'])
  const fixture = monitorFixture(
    ack,
    result(['type', 'exception_code'], ['QueryFinish', '0']),
    ack,
    result(['type', 'exception_code'], ['ExceptionWhileProcessing', '394'])
  )
  try {
    const cancel = (name: string) => Effect.runPromise(cancelRun(fixture.connection, id, name))
    await expect(cancel("x' WHERE 1 --")).rejects.toThrow('Invalid cluster name')
    expect(fixture.calls).toHaveLength(0)
    await expect(cancel('cluster-1')).rejects.toThrow('No cancellation receipt')
    expect(await cancel('cluster-1')).toBe(true)
    expect(fixture.calls).toHaveLength(4)
    expect(fixture.calls[0]?.sql).toContain("KILL QUERY ON CLUSTER 'cluster-1' WHERE query_id = {target:String}")
    expect(fixture.calls[1]?.sql).toContain('clusterAllReplicas({cluster:String}, system.query_log)')
    for (const { url, sql } of fixture.calls) {
      expect(url.searchParams.get('param_target')).toBe(id)
      expect(url.searchParams.get('param_actor')).toBe('default')
      expect(sql).toContain('user = {actor:String}')
      expect(sql).not.toContain('currentUser()')
    }
  } finally {
    fixture.stop()
  }
})

function result(fields: string[], ...data: string[][]) {
  return { meta: fields.map((name) => ({ name })), data, rows: data.length }
}

function monitorFixture(...replies: ReturnType<typeof result>[]) {
  const calls: { sql: string; url: URL }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      calls.push({ sql: await request.text(), url: new URL(request.url) })
      const body = replies.shift()
      return body ? Response.json(body) : new Response('Unexpected request', { status: 400 })
    },
  })
  return {
    connection: { endpoint: server.url, database: 'default', user: 'default', password: '' },
    calls,
    stop: () => server.stop(true),
  }
}
