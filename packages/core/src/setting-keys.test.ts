import { expect, test } from 'bun:test'
import { ChxValidationError, dictionary, materializedView, planDiff, table, validateDefinitions } from './index'

const invalidKeys = [
  'a..b', '.a', 'a.', '`a` /* comment */', '`a b`', '`a`.`b`',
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

const quotedKeys = ['`region`', '"region"', '“region”', '`\\x72egion`']

test.each([...invalidKeys, ...quotedKeys])('rejects "%s" in schemas and snapshots', (key) => {
  const defs = definitions(key)
  const hint = quotedKeys.includes(key) ? 'Write it as region.' : 'Use a plain or dotted setting name.'
  expect(validateDefinitions(defs).map(({ code, message }) => [code, message])).toEqual(
    ['table:d.t', 'materialized_view:d.mv', 'dictionary:d.dict'].map((object) => [
      'invalid_setting_key', `${object} has invalid settings key "${key}". ${hint}`,
    ])
  )
  expect(() => planDiff([], defs)).toThrow(ChxValidationError)
  expect(() => planDiff(defs, [events])).toThrow(expect.objectContaining({
    issues: [expect.objectContaining({ code: 'invalid_setting_key', message: expect.stringContaining('chkit/meta/snapshot.json') })],
  }))
})

test.each(['custom_example.region', '_Setting2', 'flatten_nested'])('accepts %s on each object', (key) => {
  expect(validateDefinitions(definitions(key))).toEqual([])
})

test('adds and resets constructor as an ordinary setting', () => {
  const next = { ...events, settings: { constructor: 1 } }
  expect(planDiff([events], [next]).operations.map(op => op.sql)).toEqual(['ALTER TABLE d.t MODIFY SETTING constructor = 1;'])
  expect(planDiff([next], [events]).operations.map(op => op.sql)).toEqual(['ALTER TABLE d.t RESET SETTING constructor;'])
})
