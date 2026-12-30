import { describe, expect, spyOn, test } from 'bun:test'

import { type CheckInputs, renderCheckText } from '../../../commands/check/output.js'

const INPUTS: CheckInputs = {
  strict: false,
  policy: { failOnPending: true, failOnChecksumMismatch: true, failOnDrift: true, failOnBrokenViews: false },
  pending: [],
  checksumMismatches: [],
  drift: null,
  views: null,
  pluginResults: [],
  tableScope: { enabled: false, matchedTables: [], matchCount: 0 },
  databaseMissing: true,
  database: undefined,
  warnings: [],
}

describe('renderCheckText', () => {
  test('a missing database without a configured name prints an empty name, as status does (#452)', () => {
    const spy = spyOn(console, 'log').mockImplementation(() => {})
    renderCheckText(INPUTS, { ok: true, failedChecks: [] })
    const lines = spy.mock.calls.map((call) => call[0])
    spy.mockRestore()

    expect(lines[0]).toBe('⚠ Database "" does not exist on the target server.')
  })

  test('only a server error shared by every view is printed without the view names', () => {
    const print = (reason: 'server_error' | 'access_denied', names: string[]) => {
      const spy = spyOn(console, 'log').mockImplementation(() => {})
      const views = { checked: 0, broken: [], notChecked: names.map((view) => ({ view, reason, error: 'no' })) }
      renderCheckText({ ...INPUTS, databaseMissing: false, views }, { ok: true, failedChecks: [] })
      const lines = spy.mock.calls.map((call) => call[0])
      spy.mockRestore()
      return lines.slice(lines.indexOf(`Views not checked: ${names.length}`) + 1)
    }
    expect(print('server_error', ['app.a', 'app.b'])).toEqual(['- every view: server_error (no)'])
    expect(print('server_error', ['app.a'])).toEqual(['- app.a: server_error (no)'])
    expect(print('access_denied', ['app.a', 'app.b'])).toEqual(['- app.a: access_denied (no)', '- app.b: access_denied (no)'])
  })
})
