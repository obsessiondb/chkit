import { describe, expect, test } from 'bun:test'
import { SQLDecodingError, type ClickHouseExecutor, type ClickHouseSettings } from '@chkit/clickhouse'
import { view } from '@chkit/core'

import { checkViews } from '../../../commands/check/views.js'

const serverError = (code: string) => Object.assign(new Error(`server said ${code}`), { code })

/** `answer` fails or answers each query that plans view app.v. `probes` lists them. */
async function check(answer: (settings: ClickHouseSettings, sql: string) => void, { analyzer = true, forced = '', seconds = 0, min = null as string | null, max = null as string | null, rejected = '', refused = (_settings: ClickHouseSettings): boolean => false, wait = async (_seconds: number): Promise<unknown> => undefined, lookup = () => {} } = {}) {
  const probes: string[] = []
  const db = {
    async query(sql: string, settings: ClickHouseSettings = {}) {
      if (sql.includes('getSetting')) {
        lookup()
        if (rejected) throw serverError(rejected)
        return [{ analyzer, forced, value: String(seconds), min, max }]
      }
      if (settings.max_execution_time && refused(settings)) throw serverError('452')
      if (sql.includes('system.tables')) {
        expect(settings).toMatchObject({ use_query_cache: 0, limit: '0', timeout_overflow_mode: 'throw', result_overflow_mode: 'throw', read_overflow_mode_leaf: 'throw' })
        return [{ database: 'app', name: 'v', engine: 'View', query: [1, 'SELECT 1'], ddl: [1, 'CREATE VIEW app.v AS SELECT 1'] }]
      }
      if (!/^(DESCRIBE|EXPLAIN)/.test(sql)) return []
      probes.push(`${sql.slice(0, 8).trim()}${settings.max_rows_to_read === '1' ? ' limited' : ''}`)
      expect(settings.max_execution_time).toBeGreaterThan(0)
      answer(settings, sql)
      return []
    },
  } as unknown as ClickHouseExecutor
  return { result: await checkViews(db, [view({ database: 'app', name: 'v', as: 'SELECT 1' })], { wait }), probes }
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

  describe('the full query has a time limit and reads everything or fails', () => {
    const CAPPED = (settings: ClickHouseSettings) => String(settings.max_rows_to_read ?? '').length > 5
    const cases: [name: string, seconds: number, refused: (settings: ClickHouseSettings) => boolean, full: ClickHouseSettings | undefined][] = [
      ['no limits', 0, () => false, { max_execution_time: 60, max_rows_to_read: '18446744073709551615' }],
      ['a shorter run time', 30, (s) => Number(s.max_execution_time) > 30, { max_execution_time: 30, max_rows_to_read: '18446744073709551615' }],
      ['a longer run time', 300, () => false, { max_execution_time: 60, max_rows_to_read: '18446744073709551615' }],
      ['a locked longer run time', 300, (s) => s.max_execution_time !== 300, { max_execution_time: 300, max_rows_to_read: '18446744073709551615' }],
      ['capped reads', 0, CAPPED, { max_execution_time: 60, read_overflow_mode: 'throw' }],
      ['no limit as locked run time', 0, (s) => Boolean(s.max_execution_time), undefined],
      ['capped reads that end early', 0, (s) => CAPPED(s) || s.read_overflow_mode === 'throw', undefined],
    ]
    for (const [name, seconds, refused, full] of cases) {
      test(name, async () => {
        const seen: ClickHouseSettings[] = []
        const { result } = await check((settings) => {
          if (settings.max_rows_to_read === '1') throw serverError('60')
          seen.push(settings)
        }, { seconds, refused })
        if (full) {
          expect(result).toEqual(HEALTHY)
          expect(seen).toMatchObject([full, full])
        } else expect(result).toMatchObject({ checked: 0, broken: [], notChecked: [{ reason: 'settings_locked' }] })
      })
    }
  })

  for (const code of ['158', '191', '307']) {
    test(`row limit ${code} of the user stops a full query: the view is not checked`, async () => {
      const { result } = await check((settings) => { throw serverError(settings.max_rows_to_read === '1' ? '60' : code) })
      expect(result).toEqual({ checked: 0, broken: [], notChecked: [{ view: 'app.v', reason: 'server_error', error: `server said 60 Not confirmed: server said ${code}` }] })
    })
  }

  test('a view whose shortened subquery fails gets a full EXPLAIN, so its join keys count', async () => {
    const { result, probes } = await check((settings, sql) => {
      if (settings.max_rows_to_read === '1') throw serverError('36')
      if (sql.startsWith('EXPLAIN')) throw serverError('386')
    })
    expect(result.broken).toEqual([{ view: 'app.v', error: 'server said 386' }])
    expect(probes).toEqual(['DESCRIBE limited', 'DESCRIBE', 'EXPLAIN'])
  })

  for (const [limits, expected] of [[{ max: '30' }, 30], [{ min: '90' }, 90], [{ min: '10', max: '300' }, 60]] as const) {
    test(`a run time that is not set but limited to ${JSON.stringify(limits)} is ${expected} seconds`, async () => {
      const seen: unknown[] = []
      const { result } = await check((settings) => { seen.push(settings.max_execution_time) }, { ...limits, refused: (settings) => settings.max_execution_time !== expected })
      expect(result).toEqual(HEALTHY)
      expect(seen).toEqual([expected, expected])
    })
  }

  test('only a full query turns a partial result into an error, so a limit cannot hide a missing common type', async () => {
    const { result } = await check((settings, sql) => {
      if (sql.startsWith('EXPLAIN')) throw serverError(settings.read_overflow_mode_leaf === 'throw' ? '158' : '386')
    })
    expect(result.broken).toEqual([{ view: 'app.v', error: 'server said 386' }])
  })

  test('with the old analyzer, any EXPLAIN error counts', async () => {
    const { result } = await check((_, sql) => { if (sql.startsWith('EXPLAIN')) throw serverError('47') }, { analyzer: false })
    expect(result.broken).toHaveLength(1)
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

  for (const [name, options] of [['readonly = 1', { rejected: '164' }], ['locked settings', { rejected: '452' }], ['force_data_skipping_indices', { forced: 'idx' }]] as const) {
    test(`tries no view as a user with ${name}`, async () => {
      const { result, probes } = await check(() => {}, options)
      expect(result.notChecked).toMatchObject([{ view: 'app.v', reason: 'settings_locked' }])
      expect(probes).toEqual([])
    })
  }
})
