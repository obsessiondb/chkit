import { expect, test } from 'bun:test'
import { planDiff, sql, table, toCreateSQL } from './index.js'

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
