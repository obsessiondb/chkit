import { expect, test } from 'bun:test'
import { ChxValidationError, dictionary, materializedView, planDiff, table, validateDefinitions } from './index'

const invalidKeys = [
  '`flatten_nested`',
  'merge_with_ttl_timeout = 3600, flatten_nested',
  'flatten_nested -- x',
  'flatten_nested /* x',
  '\u1680flatten_nested',
  '',
  '1name',
  'name\n',
  '`flatten\\x6Znested`',
]

const events = table({
  database: 'd', name: 't', engine: 'MergeTree',
  columns: [{ name: 'id', type: 'UInt64' }], primaryKey: ['id'], orderBy: ['id'],
})

function definitions(key: string) {
  const settings = { [key]: 0 }
  return [
    { ...events, settings },
    materializedView({
      database: 'd', name: 'mv', to: { database: 'd', name: 't' }, as: 'SELECT 1 AS id',
      refresh: { every: '1 HOUR', settings },
    }),
    dictionary({
      database: 'd', name: 'dict', attributes: events.columns, primaryKey: ['id'],
      source: "CLICKHOUSE(TABLE 't')", layout: 'HASHED()', lifetime: '300', settings,
    }),
  ]
}

test.each(invalidKeys)('rejects the settings key "%s" on each object', (key) => {
  const issues = validateDefinitions(definitions(key))
  expect(issues.map(({ code, message }) => [code, message])).toEqual(
    ['table:d.t', 'materialized_view:d.mv', 'dictionary:d.dict'].map((object) => [
      'invalid_setting_key', `${object} has invalid settings key "${key}". A settings key must be a plain setting name.`,
    ])
  )
})

test.each(invalidKeys)('rejects a RESET SETTING key "%s" from a previous snapshot', (key) => {
  expect(() => planDiff([{ ...events, settings: { [key]: 0 } }], [events])).toThrow(ChxValidationError)
})

test('accepts plain setting names on each object', () => {
  expect(validateDefinitions(definitions('_Setting2'))).toEqual([])
  expect(validateDefinitions(definitions('flatten_nested'))).toEqual([])
})
