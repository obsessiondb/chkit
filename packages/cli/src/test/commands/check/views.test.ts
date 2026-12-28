import { describe, expect, test } from 'bun:test'
import type { ClickHouseExecutor, ClickHouseSettings } from '@chkit/clickhouse'
import { view } from '@chkit/core'

import { checkViews } from '../../../commands/check/views.js'

const serverError = (code: string) => Object.assign(new Error(`server said ${code}`), { code })

/** `answer` fails or answers the probe of view app.v. */
function check(answer: (settings: ClickHouseSettings | undefined) => void, canChangeSettings = true) {
  const db = {
    canChangeSettings: async () => canChangeSettings,
    async query(sql: string, settings?: ClickHouseSettings) {
      if (sql.startsWith('DESCRIBE')) answer(settings)
      return []
    },
  } as unknown as ClickHouseExecutor
  return checkViews(db, [view({ database: 'app', name: 'v', as: 'SELECT 1' })])
}

describe('checkViews', () => {
  for (const code of ['159', '241', '202', '210', '999']) {
    test(`server error ${code} says nothing about the view`, async () => {
      expect(await check(() => { throw serverError(code) })).toEqual({
        checked: 0, broken: [], notChecked: [{ view: 'app.v', reason: 'server_error', error: `server said ${code}` }],
      })
    })
  }

  test('a lost connection fails the command', async () => {
    const lost = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    await expect(check(() => { throw lost })).rejects.toBe(lost)
  })

  test('an error only the read limits cause is not reported', async () => {
    expect(await check((settings) => {
      if (settings?.max_rows_to_read) throw serverError('125')
    })).toEqual({ checked: 1, broken: [], notChecked: [] })
  })

  test('a readonly = 1 user sends no settings', async () => {
    const seen: unknown[] = []
    await check((settings) => { seen.push(settings) }, false)
    expect(seen).toEqual([undefined])
  })
})
