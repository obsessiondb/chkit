import { describe, expect, test } from 'bun:test'
import type { ClickHouseExecutor, ClickHouseSettings } from '@chkit/clickhouse'
import { view } from '@chkit/core'

import { checkViews } from '../../../commands/check/views.js'

const serverError = (code: string) => Object.assign(new Error(`server said ${code}`), { code })

/** `answer` fails or answers each DESCRIBE of view app.v. */
async function check(answer: (sql: string, settings: ClickHouseSettings | undefined) => void, { analyzer = true, rejected = '', query = 'SELECT 1' } = {}) {
  const probes: string[] = []
  const db = {
    async query(sql: string, settings?: ClickHouseSettings) {
      if (sql.includes('getSetting')) {
        if (rejected) throw serverError(rejected)
        return [{ analyzer }]
      }
      if (sql.startsWith('DESCRIBE')) {
        probes.push(`${sql}${settings?.max_rows_to_read ? ' limited' : ''}`)
        answer(sql, settings)
        return []
      }
      return [{ database: 'app', name: 'v', engine: 'View', query: [1, query], ddl: [1, `CREATE VIEW app.v AS ${query}`] }]
    },
  } as unknown as ClickHouseExecutor
  return { result: await checkViews(db, [view({ database: 'app', name: 'v', as: 'SELECT 1' })]), probes }
}

const LIMITED = 'DESCRIBE (SELECT * FROM app.v) limited'

describe('checkViews', () => {
  for (const code of ['210', '999']) {
    test(`server error ${code} says nothing about the view`, async () => {
      expect((await check(() => { throw serverError(code) })).result).toEqual({
        checked: 0, broken: [], notChecked: [{ view: 'app.v', reason: 'server_error', error: `server said ${code}` }],
      })
    })
  }

  for (const code of ['159', '202', '241']) {
    test(`server limit ${code} is not tried again without the read limits`, async () => {
      const { result, probes } = await check(() => { throw serverError(code) })
      expect(result.notChecked).toMatchObject([{ reason: 'server_error' }])
      expect(probes).toEqual([LIMITED])
    })
  }

  test('a confirmation that hits a server limit keeps the first error', async () => {
    const { result } = await check((_, settings) => { throw serverError(settings?.max_rows_to_read ? '60' : '159') })
    expect(result.notChecked).toEqual([{ view: 'app.v', reason: 'server_error', error: 'server said 60 Not confirmed: server said 159' }])
  })

  test('a user who may not set the time limit confirms an error without it', async () => {
    const { result, probes } = await check((_, settings) => {
      if (settings?.max_rows_to_read) throw serverError('60')
      if (settings?.max_execution_time) throw serverError('452')
    })
    expect(result).toEqual({ checked: 1, broken: [], notChecked: [] })
    expect(probes).toHaveLength(3)
  })

  test('an unknown column is not tried again without the read limits', async () => {
    const { result, probes } = await check(() => { throw serverError('47') })
    expect(result.broken).toEqual([{ view: 'app.v', error: 'server said 47' }])
    expect(probes).toEqual([LIMITED])
  })

  test('a lost connection fails the command', async () => {
    const lost = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    await expect(check(() => { throw lost })).rejects.toBe(lost)
  })

  // Each comes from a healthy view when its scalar subquery is cut short.
  for (const code of ['38', '60', '81', '376', '675', '676', '691']) {
    test(`error ${code} counts only when the full query confirms it`, async () => {
      const healthy = await check((_, settings) => { if (settings?.max_rows_to_read) throw serverError(code) })
      expect(healthy.result).toEqual({ checked: 1, broken: [], notChecked: [] })
      expect((await check(() => { throw serverError(code) })).result.broken).toHaveLength(1)
    })
  }

  test('a table function that a readonly = 1 user may not call is not a failure', async () => {
    const { result } = await check(() => { throw serverError('164') }, { rejected: '164' })
    expect(result.notChecked).toEqual([{ view: 'app.v', reason: 'access_denied', error: 'server said 164' }])
  })

  test('a readonly = 1 user never runs a scalar subquery to confirm an error', async () => {
    const fail = (code: string, query: string) => check(() => { throw serverError(code) }, { rejected: '164', query })
    const scalar = 'SELECT toUUID((SELECT max(id) FROM app.t))'
    const unsure = await fail('376', scalar)
    expect(unsure.result).toEqual({ checked: 0, broken: [], notChecked: [{ view: 'app.v', reason: 'not_confirmed', error: 'server said 376' }] })
    expect(unsure.probes).toEqual([`DESCRIBE TABLE view(${scalar})`])
    for (const [code, query] of [['376', 'SELECT 1'], ['47', scalar], ['60', scalar]] as const) {
      const { result, probes } = await fail(code, query)
      expect(result.broken).toHaveLength(1)
      expect(probes).toHaveLength(1)
    }
  })

  for (const [name, options] of [['readonly = 1', { rejected: '164' }], ['locked settings', { rejected: '452' }], ['the old analyzer', { analyzer: false }]] as const) {
    test(`a user with ${name} sends no settings and runs no scalar subquery`, async () => {
      expect((await check(() => {}, options)).probes).toEqual(['DESCRIBE TABLE view(SELECT 1)', 'DESCRIBE TABLE app.v'])
    })
  }
})
