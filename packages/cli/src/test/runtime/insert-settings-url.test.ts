import { expect, test } from 'bun:test'

import { splitInsertSettings } from '../../runtime/insert-settings-url.js'

test.each([
  ['http://localhost/?ch_async_insert=1&clickhouse_setting_wait_for_async_insert=0', { async_insert: '1', wait_for_async_insert: '0' }],
  ['http://localhost/?clickhouse_setting_async_insert=0&ch_async_insert=TRUE&ch_wait_for_async_insert', { async_insert: 'TRUE', wait_for_async_insert: '' }],
  ['http://localhost/?ch_async_insert=0&ch_async_insert=1&clickhouse_setting_async_insert=1', { async_insert: '1' }],
  ['http://localhost/?clickhouse_setting_async_insert=1&clickhouse_setting_async_insert=0', { async_insert: '0' }],
  ['http://localhost/?ch_async_insert=1&ch_wait_for_async_insert=0&clickhouse_setting_wait_for_async_insert=1&ch_wait_for_async_insert=1', { async_insert: '1', wait_for_async_insert: '1' }],
  [' http://localhost/?ch_async_insert=0\t \n', { async_insert: '0' }],
  ['http://localhost/?ch_async_insert=%201+', { async_insert: ' 1 ' }],
] as const)('takes the insert settings out of %s (#879)', (url, settings) => {
  expect(splitInsertSettings(url)).toEqual({ url: 'http://localhost/', settings })
})

test.each([
  'http://localhost/?ch_max_threads=4&async_insert=1',
  'http://localhost/',
  'http://[broken/?ch_async_insert=1',
  'http://localhost:bad/?ch_async_insert=1',
])('leaves %s as it is (#879)', (url) => {
  expect(splitInsertSettings(url)).toEqual({ url })
})

test('keeps the other URL parameters (#879)', () => {
  expect(splitInsertSettings('http://localhost/?ch_max_threads=4&ch_async_insert=1').url).toBe('http://localhost/?ch_max_threads=4')
})
