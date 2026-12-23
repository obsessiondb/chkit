import { expect, test } from 'bun:test'
import { planDiff, sql, table, toCreateSQL, validateDefinitions } from './index.js'

const base = {
  database: 'app', name: 'events', engine: 'MergeTree',
  columns: [{ name: 'id', type: 'UInt64' }, { name: 'user-id', type: 'UInt32' }],
  orderBy: ['id', 'cityHash64(id)', 'user-id'],
}

test('sampling uses the existing key and precedes TTL and settings', () => {
  const key = sql`cityHash64(${sql.id('id')})`
  const events = table({ ...base, sampleBy: key, ttl: 'toDateTime(id)', settings: { index_granularity: 8192 } })
  expect(events.sampleBy).toBe(key.sql)
  expect(events.primaryKey).toEqual(base.orderBy)
  expect(toCreateSQL(events)).toContain('ORDER BY (`id`, cityHash64(id), `user-id`)\nSAMPLE BY cityHash64(`id`)\nTTL toDateTime(id)\nSETTINGS')
  expect(planDiff([events], [{ ...events, sampleBy: ' (cityHash64( /* comment */ "id" )) ' }]).operations).toEqual([])
  // @ts-expect-error fabricated fragments are not SQL
  expect(() => table({ ...base, sampleBy: { sql: 'id' } })).toThrow(TypeError)
})

test('only a tracked sampling key can be removed', () => {
  const old = table(base)
  const sampled = table({ ...base, sampleBy: 'user-id' })
  const changed = table({ ...base, sampleBy: 'id' })
  const statements = (from: typeof old, to: typeof old) => planDiff([from], [to]).operations.map(op => op.sql)
  expect(statements(old, old)).toEqual([])
  expect(statements(old, sampled)).toEqual(['ALTER TABLE app.events MODIFY SAMPLE BY `user-id`;'])
  expect(statements(sampled, { ...sampled, sampleBy: '"user-id"' })).toEqual([])
  expect(statements(sampled, changed)).toEqual(['ALTER TABLE app.events MODIFY SAMPLE BY `id`;'])
  expect(statements(changed, old)).toEqual(['ALTER TABLE app.events REMOVE SAMPLE BY;'])
  expect(statements(old, { ...sampled, engine: 'ReplacingMergeTree' }).at(-1)).toContain('SAMPLE BY `user-id`')
})

test('rejects invalid sampling keys before planning, including accidental blank removals', () => {
  const sampled = table({ ...base, sampleBy: 'id' })
  for (const invalid of [
    { sampleBy: ' /* empty */ ' },
    { sampleBy: 'cityHash64(id)', primaryKey: ['id'] },
    { sampleBy: 'intHash32(id)' },
    { sampleBy: '"missing"', orderBy: ['"missing"'], primaryKey: ['"missing"'] },
    { engine: 'Memory' },
    ...['String', 'Int32', 'UInt128', 'Nullable(UInt8)'].map(type => ({
      columns: [{ name: 'id', type }], sampleBy: '`id`', orderBy: ['id'], primaryKey: ['id'],
    })),
  ]) {
    const target = { ...sampled, ...invalid }
    expect(validateDefinitions([target]).map(issue => issue.code)).toContain('invalid_sampling_key')
    expect(() => planDiff([sampled], [target])).toThrow('Schema validation failed')
  }
})

test('sampling keeps significant whitespace in a pulled key expression', () => {
  const key = "cityHash64(id, 'a\\x20\\x20b')"
  const events = table({ ...base, primaryKey: [key], orderBy: [key, 'id'], sampleBy: "cityHash64(id, 'a  b')" })
  expect(planDiff([], [events]).operations.at(-1)?.sql).toContain(`SAMPLE BY ${key}`)
  expect(planDiff([events], [{ ...events, sampleBy: key }]).operations).toEqual([])
  expect(() => planDiff([events], [{ ...events, sampleBy: "cityHash64(id, 'a b')" }])).toThrow()
})

test('respects independent ClickHouse sampling settings on pulled tables', () => {
  const outside = table({ ...base, orderBy: ['id'], sampleBy: 'intHash32(id)' })
  const signed = table({ ...base, columns: [{ name: 'id', type: 'Int64' }], orderBy: ['id'], sampleBy: 'id' })
  const allowOutside = { compatibility_allow_sampling_expression_not_in_primary_key: '1' }
  const disableType = { check_sample_column_is_correct: '0' }
  expect(toCreateSQL({ ...outside, settings: allowOutside })).toContain('SAMPLE BY intHash32(id)')
  expect(toCreateSQL({ ...signed, settings: disableType })).toContain('SAMPLE BY `id`')
  expect(() => toCreateSQL({ ...outside, settings: disableType })).toThrow()
  expect(() => toCreateSQL({ ...signed, settings: allowOutside })).toThrow()
})

test('matches equivalent arithmetic and split entries while preserving quoted commas', () => {
  const mod = table({ ...base, orderBy: ['modulo(id, 8)'], sampleBy: 'id % 8' })
  expect(planDiff([mod], [{ ...mod, sampleBy: 'modulo(id, 8)' }]).operations).toEqual([])
  expect(() => toCreateSQL({ ...mod, sampleBy: 'id % 9' })).toThrow()
  const split = table({
    ...base, columns: [...base.columns, { name: 'a, b', type: 'UInt64' }],
    orderBy: ['a, b', 'cityHash64(id', '`user-id`)'], sampleBy: 'cityHash64(id, "user-id")',
  })
  expect(toCreateSQL(split)).toContain('SAMPLE BY cityHash64(id, "user-id")')
  expect(toCreateSQL({ ...split, sampleBy: 'a, b' })).toContain('SAMPLE BY `a, b`')
})
