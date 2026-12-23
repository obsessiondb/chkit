import { expect, test } from 'bun:test'
import { planDiff, sql, table, toCreateSQL, view } from './index.js'

const base = { database: 'app', name: 'daily', engine: 'MergeTree', orderBy: ['id'] }
const columns = [{ name: 'id', type: 'UInt64' }]

test('table as accepts a single query and preserves quoted whitespace', () => {
  const def = table({ ...base, columns, as: "SELECT length('a  ; b') AS id; -- done" })
  expect(toCreateSQL(def)).toContain("AS\nSELECT length('a  ; b') AS id;")
  for (const as of ['', '-- comment', 'INSERT INTO t SELECT 1', 'SELECT 1; SELECT 2']) {
    expect(() => table({ ...base, columns, as })).toThrow('one SELECT')
  }
  const deferred = table({ ...base, columns: 'infer', as: sql`SELECT 1 AS id` })
  expect(() => toCreateSQL(deferred)).toThrow()
})

test('only the first create loads data, including when the table is later replaced', () => {
  const first = table({ ...base, columns, as: 'SELECT 1 AS id' })
  const edited = table({ ...base, columns, as: 'SELECT 2 AS id' })
  expect(planDiff([first], [edited]).operations).toEqual([])
  expect(planDiff([first], [table({ ...base, columns })]).operations).toEqual([])
  const replaced = planDiff([first], [{ ...edited, engine: 'ReplacingMergeTree' }])
  expect(replaced.operations.map((op) => op.type)).toEqual(['drop_table', 'create_table'])
  expect(replaced.operations[1]?.sql).not.toContain('SELECT')
})

test('a new load cannot run on every replica or read a dropped or recreated table', () => {
  const source = table({ ...base, columns })
  const copy = table({ ...base, name: 'copy', columns, as: 'SELECT id FROM app.daily' })
  expect(() => planDiff([], [copy], { cluster: 'cluster' })).toThrow()
  expect(() => planDiff([source], [copy])).toThrow()
  expect(() => planDiff([source], [copy, { ...source, engine: 'ReplacingMergeTree' }])).toThrow()
  const via = view({ database: 'app', name: 'via', as: 'SELECT id FROM app.daily' })
  expect(() => planDiff([source, via], [via, { ...copy, as: 'SELECT id FROM app.via' }])).toThrow()
  expect(planDiff([source, copy], [copy]).operations.map((op) => op.type)).toEqual(['drop_table'])
})
