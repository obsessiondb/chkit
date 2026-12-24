import { expect, test } from 'bun:test'
import { keyReader } from './key-columns.js'

test('key dependencies are per clause and preserve the original names and tuple syntax', () => {
  const read = keyReader('p.events', [
    { name: 'TRUE', is_in_partition_key: 1 },
    { name: 'infinity', is_in_sorting_key: 1 },
    { name: 'inf', is_in_primary_key: 1 },
  ])
  expect(read('partition', 'cityHash64(true, true)', 'cityHash64(TRUE, true)')).toBe('cityHash64(`TRUE`, true)')
  expect(read('sorting', '(cityHash64(inf, inf), id)', 'cityHash64(inf, infinity), id')).toBe('(cityHash64(inf, `infinity`), id)')
  expect(read('primary', 'cityHash64(inf, inf)', 'cityHash64(inf, infinity)')).toBe('cityHash64(`inf`, inf)')
  expect(read('sampling', 'cityHash64(id, inf)')).toBe('cityHash64(id, inf)')
})

test('only an unambiguous occurrence can be repaired', () => {
  const read = keyReader('p.events', [{ name: 'true', is_in_partition_key: 1 }])
  expect(read('partition', "cityHash64('true', true)")).toBe("cityHash64('true', `true`)")
  expect(read('partition', 'cityHash64(true, `true`)')).toBe('cityHash64(true, `true`)')
  expect(() => read('partition', 'cityHash64(true, true)')).toThrow('partition key of p.events')
  expect(() => read('partition', 'cityHash64(id)')).toThrow('partition key of p.events')
})
