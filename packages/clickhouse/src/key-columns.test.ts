import { expect, test } from 'bun:test'
import { keyReader } from './key-columns.js'

test('key dependencies are per clause and preserve the original names and tuple syntax', () => {
  const { readKey: read, ambiguousKeys } = keyReader([
    { name: 'TRUE', is_in_partition_key: 1 },
    { name: 'infinity', is_in_sorting_key: 1 },
    { name: 'inf', is_in_primary_key: 1 },
  ])
  expect(read('partitionBy', 'cityHash64(true, true)', 'cityHash64(TRUE, true)')).toBe('cityHash64(`TRUE`, true)')
  expect(read('orderBy', '(cityHash64(inf, inf), id)', 'cityHash64(inf, infinity), id')).toBe('(cityHash64(inf, `infinity`), id)')
  expect(read('primaryKey', 'cityHash64(inf, inf)', 'cityHash64(inf, infinity)')).toBe('cityHash64(`inf`, inf)')
  expect(read('sampleBy', 'cityHash64(id, inf)')).toBe('cityHash64(id, inf)')
  expect(ambiguousKeys).toEqual([])
})

test('only an unambiguous occurrence can be repaired', () => {
  const { readKey: read, ambiguousKeys } = keyReader([{ name: 'true', is_in_partition_key: 1 }])
  expect(read('partitionBy', "cityHash64('true', true)")).toBe("cityHash64('true', `true`)")
  expect(read('partitionBy', 'cityHash64(true, `true`)')).toBe('cityHash64(true, `true`)')
  expect(read('partitionBy', '(id, true, t. /* field */ true)')).toBe('(id, `true`, t. /* field */ true)')
  expect(ambiguousKeys).toEqual([])
  expect(read('partitionBy', 'cityHash64(true, true)')).toBe('cityHash64(true, true)')
  expect(ambiguousKeys).toEqual(['partitionBy'])
})
