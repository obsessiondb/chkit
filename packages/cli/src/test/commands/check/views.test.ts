import { describe, expect, test } from 'bun:test'
import { SQLDecodingError, type ClickHouseExecutor, type ClickHouseSettings } from '@chkit/clickhouse'
import { view } from '@chkit/core'

import { checkViews } from '../../../commands/check/views.js'

const serverError = (code: string) => Object.assign(new Error(`server said ${code}`), { code })

/** `answer` fails or answers each query that plans view app.v. `probes` lists them. */
async function check(answer: (settings: ClickHouseSettings, sql: string) => void, { analyzer = true, rejected = '', pending = false, wait = async (_seconds: number): Promise<unknown> => undefined, lookup = () => {} } = {}) {
  const probes: string[] = []
  const db = {
    async query(sql: string, settings: ClickHouseSettings = {}) {
      if (sql.includes('getSetting')) {
        lookup()
        if (rejected) throw serverError(rejected)
        return [{ analyzer }]
      }
      if (!/^(DESCRIBE|EXPLAIN)/.test(sql)) return []
      probes.push(`${sql.slice(0, 8).trim()}${settings.max_rows_to_read === '1' ? ' limited' : ''}`)
      answer(settings, sql)
      return []
    },
  } as unknown as ClickHouseExecutor
  return { result: await checkViews(db, [view({ database: 'app', name: 'v', as: 'SELECT 1' })], { pending, wait }), probes }
}

const HEALTHY = { checked: 1, broken: [], notChecked: [] }

describe('checkViews', () => {
  for (const code of ['159', '202', '210', '241', '373']) {
    test(`server error ${code} says nothing about the view, which is tried again twice`, async () => {
      const { result, probes } = await check(() => { throw serverError(code) })
      expect(result).toEqual({ checked: 0, broken: [], notChecked: [{ view: 'app.v', reason: 'server_error', error: `server said ${code}` }] })
      expect(probes).toEqual(['DESCRIBE limited', 'DESCRIBE limited', 'DESCRIBE limited'])
    })
  }

  for (const code of ['201', '396', '636']) {
    test(`server error ${code} is not temporary, so the view is not tried again`, async () => {
      const { result, probes } = await check(() => { throw serverError(code) })
      expect(result.notChecked).toMatchObject([{ reason: 'server_error' }])
      expect(probes).toEqual(['DESCRIBE limited'])
    })
  }

  for (const step of ['DESCRIBE', 'EXPLAIN']) {
    test(`a limit that stops ${step} counts only until the view passes or is broken`, async () => {
      const verdictAfter = async (attempts: number, code?: string) => {
        const waits: number[] = []
        const { result } = await check((_, sql) => {
          if (!sql.startsWith(step)) return
          if (waits.length < attempts) throw serverError('241')
          if (code) throw serverError(code)
        }, { wait: async (seconds) => waits.push(seconds) })
        return { result, waits }
      }
      expect(await verdictAfter(1)).toEqual({ result: HEALTHY, waits: [10] })
      expect((await verdictAfter(2, '386')).result.broken).toEqual([{ view: 'app.v', error: 'server said 386' }])
      expect(await verdictAfter(3)).toEqual({ result: { checked: 0, broken: [], notChecked: [{ view: 'app.v', reason: 'server_error', error: 'server said 241' }] }, waits: [10, 30] })
    })
  }

  test('a limit that stops the lookup of the views is tried again, then reported for every view', async () => {
    let failures = 2
    const lookup = () => { if (failures-- > 0) throw serverError('202') }
    expect((await check(() => {}, { lookup })).result).toEqual(HEALTHY)
    failures = 3
    expect((await check(() => {}, { lookup })).result).toEqual({ checked: 0, broken: [], notChecked: [{ view: 'app.v', reason: 'server_error', error: 'server said 202' }] })
  })

  test('an unreadable view definition is not a server limit: the lookup fails at once', async () => {
    const lookup = () => { throw new SQLDecodingError('invalid UTF-8') }
    const wait = () => { throw new Error('waited') }
    await expect(check(() => {}, { lookup, wait })).rejects.toThrow('invalid UTF-8')
  })

  test('a used up quota after a memory limit does not pass a view whose joins were not checked', async () => {
    let code = '241'
    const { result } = await check((_, sql) => { if (sql.startsWith('EXPLAIN')) throw serverError(code) }, { wait: async () => { code = '201' } })
    expect(result).toEqual({ checked: 0, broken: [], notChecked: [{ view: 'app.v', reason: 'server_error', error: 'server said 201' }] })
  })

  test('an unknown column is not tried again', async () => {
    const { result, probes } = await check(() => { throw serverError('47') })
    expect(result.broken).toEqual([{ view: 'app.v', error: 'server said 47' }])
    expect(probes).toEqual(['DESCRIBE limited'])
  })

  test('an error a shortened subquery can cause counts only when the full query confirms it', async () => {
    expect((await check((settings) => { if (settings.max_rows_to_read === '1') throw serverError('691') })).result).toEqual(HEALTHY)
    expect((await check(() => { throw serverError('691') })).result.broken).toHaveLength(1)
  })

  test('a confirmation that hits a server limit keeps the first error', async () => {
    const { result } = await check((settings) => { throw serverError(settings.max_rows_to_read === '1' ? '60' : '159') })
    expect(result.notChecked).toEqual([{ view: 'app.v', reason: 'server_error', error: 'server said 60 Not confirmed: server said 159' }])
  })

  test('a user who may not set 60 seconds confirms an error without it', async () => {
    const { result } = await check((settings) => {
      if (settings.max_rows_to_read === '1') throw serverError('60')
      if (settings.max_execution_time) throw serverError('452')
    })
    expect(result).toEqual(HEALTHY)
  })

  for (const [locked, kept] of [
    [[], [60, true, undefined]],
    [['max_rows_to_read'], [60, false, 'throw']],
    [['max_execution_time'], [undefined, false, 'throw']],
    [['max_rows_to_read', 'read_overflow_mode'], [60, false, undefined]],
    [['max_execution_time', 'max_rows_to_read', 'read_overflow_mode'], [undefined, false, undefined]],
  ] as const) {
    test(`the full query of a user who may not change ${locked.join(', ') || 'nothing'} gives up as little as possible`, async () => {
      const full: unknown[] = []
      const { result } = await check((settings) => {
        if (settings.max_rows_to_read !== '1') {
          if (locked.some((name) => settings[name] !== undefined)) throw serverError('452')
          full.push([settings.max_execution_time, settings.max_rows_to_read !== undefined, settings.read_overflow_mode])
        }
        throw serverError('60')
      }, { pending: true })
      expect(full).toEqual([kept])
      expect(result.notChecked).toEqual([{ view: 'app.v', reason: 'not_created', error: 'server said 60' }])
    })
  }

  test('a row limit that stays in the full query says nothing about the view', async () => {
    const { result, probes } = await check((settings) => { throw serverError(settings.max_rows_to_read === '1' ? '60' : '158') })
    expect(result.notChecked).toEqual([{ view: 'app.v', reason: 'server_error', error: 'server said 60 Not confirmed: server said 158' }])
    expect(probes).toEqual(['DESCRIBE limited', 'DESCRIBE'])
  })

  test('only a missing common type counts from EXPLAIN', async () => {
    const explain = async (code: string) => (await check((_, sql) => { if (sql.startsWith('EXPLAIN')) throw serverError(code) })).result
    expect(await explain('620')).toEqual(HEALTHY)
    expect(await explain('158')).toEqual(HEALTHY)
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
