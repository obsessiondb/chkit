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

function definitions(key: string, extra: Record<string, number> = {}) {
  const settings = { [key]: 0, ...extra }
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

test.each(['`merge_with_ttl_timeout`', '"merge_with_ttl_timeout"', '“merge_with_ttl_timeout”', '`\\x6derge_with_ttl_timeout`'])(
  'normalizes %s on every object before diffing', (key) => {
    const plain = definitions('merge_with_ttl_timeout')
    expect(planDiff(definitions(key), plain).operations).toEqual([])
    expect(planDiff(plain, definitions(key)).operations).toEqual([])
  }
)

test('modifies a quoted snapshot setting by its plain name', () => {
  const old = { ...events, settings: { '`merge_with_ttl_timeout`': 0 } }
  const next = { ...events, settings: { merge_with_ttl_timeout: 60 } }
  expect(planDiff([old], [next]).operations.map(op => op.sql)).toEqual([
    'ALTER TABLE d.t MODIFY SETTING merge_with_ttl_timeout = 60;',
  ])
})

test('accepts dotted settings on every object', () => {
  expect(validateDefinitions(definitions('custom_example.region'))).toEqual([])
})

test('reports both conflicting spellings before either value is lost', () => {
  const defs = definitions('`region`', { region: 1 })
  expect(validateDefinitions(defs).map(issue => issue.message)).toEqual(
    ['table:d.t', 'materialized_view:d.mv', 'dictionary:d.dict'].map(object =>
      `${object} has conflicting settings keys "\`region\`" and "region".`)
  )
  expect(() => planDiff([], defs)).toThrow(ChxValidationError)
})

test('points to the snapshot when a RESET key cannot be recovered', () => {
  expect(() => planDiff([{ ...events, settings: { 'bad key': 1 } }], [events])).toThrow(
    expect.objectContaining({ issues: [expect.objectContaining({
      message: expect.stringMatching(/snapshot.*bad key.*Fix.*snapshot\.json/),
    })] })
  )
})

test('a collision does not make the default granularity conflict with a quoted key', () => {
  const settings = { '`index_granularity`': 4096, '`region`': 1, region: 2 }
  expect(() => planDiff([], [{ ...events, settings }])).toThrow(expect.objectContaining({
    issues: [expect.objectContaining({ message: 'table:d.t has conflicting settings keys "`region`" and "region".' })],
  }))
})
