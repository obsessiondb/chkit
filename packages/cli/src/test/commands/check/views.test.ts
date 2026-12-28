import { describe, expect, test } from 'bun:test'
import type { ClickHouseExecutor, ClickHouseSettings } from '@chkit/clickhouse'
import { view } from '@chkit/core'

import { checkViews } from '../../../commands/check/views.js'

const serverError = (code: string) => Object.assign(new Error(`server said ${code}`), { code })

/** `answer` fails or answers each query that plans view app.v. `probes` lists them. */
async function check(answer: (settings: ClickHouseSettings, sql: string) => void, { analyzer = true, rejected = '' } = {}) {
  const probes: string[] = []
  const db = {
    async query(sql: string, settings: ClickHouseSettings = {}) {
      if (sql.includes('getSetting')) {
        if (rejected) throw serverError(rejected)
        return [{ analyzer }]
      }
      if (!/^(DESCRIBE|EXPLAIN)/.test(sql)) return []
      probes.push(`${sql.slice(0, 8).trim()}${settings.max_rows_to_read ? ' limited' : ''}`)
      answer(settings, sql)
      return []
    },
  } as unknown as ClickHouseExecutor
  return { result: await checkViews(db, [view({ database: 'app', name: 'v', as: 'SELECT 1' })]), probes }
}

const HEALTHY = { checked: 1, broken: [], notChecked: [] }

describe('checkViews', () => {
  for (const code of ['159', '202', '210', '241', '373']) {
    test(`server error ${code} says nothing about the view and is not tried again`, async () => {
      const { result, probes } = await check(() => { throw serverError(code) })
      expect(result).toEqual({ checked: 0, broken: [], notChecked: [{ view: 'app.v', reason: 'server_error', error: `server said ${code}` }] })
      expect(probes).toEqual(['DESCRIBE limited'])
    })
  }

  test('an unknown column is not tried again', async () => {
    const { result, probes } = await check(() => { throw serverError('47') })
    expect(result.broken).toEqual([{ view: 'app.v', error: 'server said 47' }])
    expect(probes).toEqual(['DESCRIBE limited'])
  })

  test('an error a shortened subquery can cause counts only when the full query confirms it', async () => {
    expect((await check((settings) => { if (settings.max_rows_to_read) throw serverError('691') })).result).toEqual(HEALTHY)
    expect((await check(() => { throw serverError('691') })).result.broken).toHaveLength(1)
  })

  test('a confirmation that hits a server limit keeps the first error', async () => {
    const { result } = await check((settings) => { throw serverError(settings.max_rows_to_read ? '60' : '159') })
    expect(result.notChecked).toEqual([{ view: 'app.v', reason: 'server_error', error: 'server said 60 Not confirmed: server said 159' }])
  })

  test('a user who may not set 60 seconds confirms an error without it', async () => {
    const { result } = await check((settings) => {
      if (settings.max_rows_to_read) throw serverError('60')
      if (settings.max_execution_time) throw serverError('452')
    })
    expect(result).toEqual(HEALTHY)
  })

  test('only a missing common type counts from EXPLAIN', async () => {
    const explain = async (code: string) => (await check((_, sql) => { if (sql.startsWith('EXPLAIN')) throw serverError(code) })).result
    expect(await explain('620')).toEqual(HEALTHY)
    expect((await explain('386')).broken).toHaveLength(1)
  })

  test('a lost connection is a server error', async () => {
    const lost = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    expect((await check(() => { throw lost })).result.notChecked).toEqual([{ view: 'app.v', reason: 'server_error', error: 'socket hang up' }])
  })

  for (const [name, options] of [['readonly = 1', { rejected: '164' }], ['locked settings', { rejected: '452' }], ['the old analyzer', { analyzer: false }]] as const) {
    test(`tries no view as a user with ${name}`, async () => {
      const { result, probes } = await check(() => {}, options)
      expect(result.notChecked).toMatchObject([{ view: 'app.v', reason: 'settings_locked' }])
      expect(probes).toEqual([])
    })
  }
})
