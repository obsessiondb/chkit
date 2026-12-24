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
  expect(planDiff([], [events]).operations.at(-1)?.sql).toContain("SAMPLE BY cityHash64(id, 'a  b')")
  expect(planDiff([events], [{ ...events, sampleBy: key }]).operations).toEqual([])
  expect(() => planDiff([events], [{ ...events, sampleBy: "cityHash64(id, 'a b')" }])).toThrow()
})

test('sample keys preserve whitespace after paired and unpaired backslashes', () => {
  const key = (body: string) => `cityHash64(id, 'A${body}B')`
  for (const gap of ['  ', '\t']) {
    const escaped = gap === '\t' ? '\\x09' : '\\x20\\x20'
    for (const count of [0, 1, 2, 3]) {
      const slashes = '\\'.repeat(count)
      const raw = key(slashes + gap)
      const stored = key(slashes + (count % 2 ? gap : escaped))
      const events = table({ ...base, orderBy: [raw], sampleBy: raw })
      expect(planDiff([], [events]).operations.at(-1)?.sql).toContain(`SAMPLE BY ${raw}\n`)
      expect(planDiff([events], [{ ...events, sampleBy: stored }]).operations).toEqual([])
      expect(planDiff([], [{ ...events, orderBy: [stored], primaryKey: [stored] }]).operations.at(-1)?.type).toBe('create_table')
      expect(() => planDiff([], [{ ...events, sampleBy: key(' ') }])).toThrow()
    }
  }
})

test('sampling and sorting keep name and spacing equivalence beside casts and opaque strings', () => {
  for (const [order, sampleBy] of [
    ['cityHash64(id::String)', 'cityHash64(`id`::String)'],
    ['cityHash64(id::String)', '(cityHash64(id::String))'],
    ["cityHash64(id, '::')", "(cityHash64(id,   '::'))"],
    ["cityHash64(id, '\\d')", "cityHash64( `id`, '\\d' )"],
    ["cityHash64(id, x'41')", "cityHash64( id, x'41' )"],
  ] as const) {
    const events = table({ ...base, orderBy: [order], sampleBy: order })
    expect(planDiff([events], [{ ...events, sampleBy }]).operations).toEqual([])
  }
})

test('sample membership accepts equivalent casts without relaxing migration plans', () => {
  const comment = 'cityHash64(id, -- day\n toDate(ts)::Date)'
  const columns = [...base.columns, { name: 'ts', type: 'DateTime' }]
  for (const [order, sampleBy] of [
    [comment, comment],
    ['modulo(id::UInt32, 8)', 'id::UInt32 % 8'],
    ['cityHash64(toDate(ts)::Date)', 'cityHash64(toDate(`ts`)::Date)'],
    ['cityHash64(id,1::UInt8)', 'cityHash64(id, 1::UInt8)'],
  ] as const) {
    const def = table({ ...base, columns, orderBy: [order], sampleBy })
    expect(planDiff([def], [def]).operations).toEqual([])
  }
  for (const [order, sampleBy] of [
    ['cityHash64(id,1::UInt8)', 'cityHash64(id, 2::UInt8)'],
    ['cityHash64(id::String, true)', 'cityHash64(id::String, `true`)'],
    ["cityHash64(('a  b', 1)::String)", "cityHash64(('a\\x20\\x20b', 1)::String)"],
    ["cityHash64(id::String, x'41')", "cityHash64(id::String, x '41')"],
  ] as const) {
    const def = table({ ...base, orderBy: [order], sampleBy })
    expect(() => planDiff([], [def])).toThrow('Schema validation failed')
  }
})

test('adopting stored key literals preserves the table and sampling key', () => {
  const sampled = (literal: string) => {
    const key = `cityHash64(id, ${literal})`
    return table({ ...base, orderBy: [key], sampleBy: key })
  }
  const equivalent = (raw: string, stored: string) => {
    expect(planDiff([sampled(raw)], [sampled(stored)]).operations).toEqual([])
  }
  equivalent("'A\\  B'", "'A\\\\\\x20\\x20B'")
  equivalent("'A\\\\  B'", "'A\\\\\\x20\\x20B'")
  equivalent("'A\\\tB'", "'A\tB'")
  equivalent("'A  B'::String", "'A\\x20\\x20B'::String")
  for (const control of ['\t', '\n', '\v', '\f', '\r']) {
    equivalent(`'A\\${control}B'`, `'A\\x0${control.charCodeAt(0).toString(16)}B'`)
  }
  for (const [before, after] of [
    ["'A\\  B'", "'A  B'"], ["'A\\\tB'", "'A B'"], ["'A\\\tB'", "'A\\\\\tB'"],
    ["'\\xFF'", "'\\xFE'"], ["'\\xFF'", "'�'"], ["'\\xZZ'", "'\\\\xZZ'"],
    ["'\\q'", "'\\\\q'"], ["x'41'", "x'\\x34\\x31'"],
    ["('A  B',1)::String", "('A\\x20\\x20B',1)::String"],
    ["['A  B']::String", "['A\\x20\\x20B']::String"],
    ["x'41'", "x '41'"], ["b'01'", "b'\\x30\\x31'"],
    ["-1::String", "- 1::String"], ["toString( id )::String", "toString(id)::String"],
    ['(1,  2)::String', '(1, 2)::String'],
  ] as const) {
    const previous = sampled(before)
    expect(planDiff([], [previous]).operations.at(-1)?.sql).toContain(`SAMPLE BY ${previous.sampleBy}\n`)
    expect(planDiff([previous], [sampled(after)]).operations[0]?.type).toBe('drop_table')
  }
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

test('integer display widths preserve signedness for direct sampling columns', () => {
  const sampled = (type: string) => table({
    ...base, columns: [{ name: 'id', type }], orderBy: ['id'], sampleBy: 'id',
  })
  for (const type of [
    'INT(11) UNSIGNED', 'INT(4) UNSIGNED', 'BIGINT(20) UNSIGNED', 'UInt64(16)',
    'YEAR(8)', 'TINYINT(1) UNSIGNED', 'BIT(1)', 'SET(77)', 'int ( 4 ) unsigned',
  ]) {
    expect(planDiff([], [sampled(type)]).operations.at(-1)?.sql).toContain('SAMPLE BY `id`')
  }
  for (const type of ['INT(11)', 'INT(4) SIGNED', 'BIGINT(20)', 'Int64(16)', 'TINYINT(1)', 'UInt128(16)']) {
    expect(validateDefinitions([sampled(type)]).map(issue => issue.code)).toContain('invalid_sampling_key')
  }
})

test('compares arithmetic with a function operand and keeps its arguments significant', () => {
  const events = table({ ...base, orderBy: ['modulo(intHash32(id), 8)'], sampleBy: 'intHash32(id) % 8' })
  expect(planDiff([events], [{ ...events, sampleBy: 'modulo(intHash32(id), 8)' }]).operations).toEqual([])
  expect(() => toCreateSQL({ ...events, sampleBy: 'intHash32(id) % 9' })).toThrow()
  expect(() => toCreateSQL({ ...events, sampleBy: 'intHash64(id) % 8' })).toThrow()
})

test('enables required settings before sampling and removes sampling before its column', () => {
  const before = table({ ...base, orderBy: ['id'] })
  const outside = table({
    ...base, orderBy: ['id'], sampleBy: 'user-id',
    settings: { compatibility_allow_sampling_expression_not_in_primary_key: 1 },
  })
  expect(planDiff([before], [outside]).operations.map(op => op.type)).toEqual([
    'alter_table_modify_setting', 'alter_table_modify_sample_by',
  ])
  const after = table({ ...base, orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }] })
  expect(planDiff([outside], [after]).operations.map(op => op.type)).toEqual([
    'alter_table_modify_sample_by', 'alter_table_drop_column', 'alter_table_reset_setting',
  ])
  expect(planDiff([outside], [{ ...after, sampleBy: 'id' }]).operations.map(op => op.sql)).toEqual([
    'ALTER TABLE app.events MODIFY SAMPLE BY `id`;',
    'ALTER TABLE app.events DROP COLUMN IF EXISTS `user-id`;',
    'ALTER TABLE app.events RESET SETTING compatibility_allow_sampling_expression_not_in_primary_key;',
  ])
  const replacement = table({
    ...base, orderBy: ['id'], columns: [...after.columns, { name: 'v', type: 'UInt32' }],
    sampleBy: 'intHash32(v)', settings: outside.settings,
  })
  expect(planDiff([outside], [replacement]).operations.map(op => op.type)).toEqual([
    'alter_table_add_column', 'alter_table_modify_sample_by', 'alter_table_drop_column',
  ])
})
