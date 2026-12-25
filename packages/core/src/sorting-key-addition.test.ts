import { expect, test } from 'bun:test'
import { planDiff, table } from './index.js'
import { applyOnClusterToPlan } from './on-cluster.js'

const tenant = { name: 'tenant', type: 'UInt64' }
const id = { name: 'id', type: 'UInt64' }
const seq = { name: 'seq', type: 'UInt64' }
const events = table({
  database: 'app', name: 'events', engine: 'MergeTree', columns: [tenant, id],
  primaryKey: ['tenant'], orderBy: ['tenant', 'cityHash64(id)'],
})
const extended = { ...events, columns: [tenant, id, seq], orderBy: [...events.orderBy, 'seq'] }

test('the grouped ADD provides its column before readers and keeps unrelated actions independent', () => {
  const plan = planDiff([{ ...events, columns: [...events.columns, { ...seq, name: 'obsolete' }] }], [{
    ...extended,
    columns: [
      ...extended.columns,
      { name: 'a', type: 'UInt64', default: { expression: 'seq + 1' } },
      { name: 'extra', type: 'String' },
    ],
    indexes: [{ name: 'idx', type: 'minmax', expression: 'seq', granularity: 1 }],
  }])
  expect(plan.renameSuggestions).toEqual([])
  expect(plan.operations.map(op => op.key)).toEqual([
    'table:app.events:column:extra', 'table:app.events:column:obsolete', 'table:app.events:column:seq',
    'table:app.events:column:a', 'table:app.events:index:idx',
  ])
  expect(plan.operations[1]?.risk).toBe('danger')
  expect(applyOnClusterToPlan(plan, 'cluster').operations[2]).toEqual({
    type: 'alter_table_add_column', key: 'table:app.events:column:seq', risk: 'caution',
    sql: "ALTER TABLE app.events ON CLUSTER 'cluster' ADD COLUMN IF NOT EXISTS `seq` UInt64, MODIFY ORDER BY (`tenant`, cityHash64(id), `seq`);",
  })
})

test('the rendered prefix and suffix respect expression commas, quoted names and column metadata', () => {
  const old = { ...events, orderBy: ['tenant', 'cityHash64(id, tenant)'] }
  const next = {
    ...extended, columns: [tenant, id, { ...seq, name: 'a, b', comment: "it's new" }],
    orderBy: ['tenant, cityHash64( id, tenant )', '`a, b`'],
  }
  expect(planDiff([old], [next]).operations.map(op => op.sql)).toEqual([
    "ALTER TABLE app.events ADD COLUMN IF NOT EXISTS `a, b` UInt64 COMMENT 'it''s new', MODIFY ORDER BY (`tenant`, cityHash64( id, tenant ), `a, b`);",
  ])
  expect(planDiff([next], [next]).operations).toEqual([])
})

test('extends a key whose array was split across entries in an older snapshot', () => {
  for (const parts of [['[id', '1][1]'], ['[id', '1', '2][1]']]) {
    const old = { ...events, primaryKey: parts, orderBy: parts }
    const key = parts.join(', ')
    const next = { ...extended, primaryKey: [key], orderBy: [key, 'seq'] }
    expect(planDiff([old], [next]).operations.map(op => op.sql)).toEqual([
      `ALTER TABLE app.events ADD COLUMN IF NOT EXISTS \`seq\` UInt64, MODIFY ORDER BY (${key}, \`seq\`);`,
    ])
    const changed = { ...next, orderBy: [key.replace('[1]', '[2]'), 'seq'] }
    expect(planDiff([old], [changed]).operations.map(op => op.type)).toEqual(['drop_table', 'create_table'])
  }
})

test('incompatible sorting changes retain the destructive recreation guard', () => {
  for (const next of [
    { ...extended, primaryKey: extended.orderBy },
    { ...extended, orderBy: ['tenant', 'id', 'seq'] },
    { ...extended, orderBy: ['tenant', 'seq', 'cityHash64(id)'] },
    { ...extended, orderBy: [...events.orderBy, 'id'] },
    { ...extended, orderBy: [...events.orderBy, 'seq + id'] },
    { ...extended, columns: [tenant, { ...id, type: 'String' }, seq] },
    { ...extended, columns: [tenant, id, { ...seq, default: 0 }] },
    { ...extended, columns: [tenant, id, { ...seq, nullable: true }] },
    { ...extended, columns: [tenant, id, { ...seq, type: 'Nullable(UInt64)' }] },
    { ...extended, columns: [tenant, id, { ...seq, defaultKind: 'MATERIALIZED' as const, default: { expression: 'id' } }] },
    { ...extended, partitionBy: 'tenant' },
    { ...extended, settings: { index_granularity: 4096 } },
    { ...extended, engine: 'ReplacingMergeTree' },
  ]) {
    const plan = planDiff([{ ...events, engine: next.engine }], [next])
    expect(plan.operations.map(op => op.type)).toEqual(['drop_table', 'create_table'])
    expect(plan.riskSummary.danger).toBe(1)
  }
})

test('an implicit primary key must be pinned to its original columns', () => {
  const old = table({ ...events, primaryKey: undefined })
  const next = table({ ...extended, primaryKey: undefined })
  expect(planDiff([old], [next]).operations.map(op => op.type)).toEqual(['drop_table', 'create_table'])
  const pinned = { ...next, primaryKey: old.orderBy }
  expect(planDiff([old], [pinned]).operations.map(op => op.type)).toEqual(['alter_table_add_column'])
})

test('a direction or a single tuple in the existing key cannot be extended in place', () => {
  for (const orderBy of [['tenant', 'id DESC'], ['tenant', 'cityHash64(id)asc'], ['tenant ASC', 'id'], ['(tenant, id)'], ['tuple(tenant, id)']]) {
    const plan = planDiff([{ ...events, orderBy }], [{ ...extended, orderBy: [...orderBy, 'seq'] }])
    expect(plan.operations.map(op => op.type)).toEqual(['drop_table', 'create_table'])
  }
  const orderBy = ['tenant', "cityHash64('x DESC, y', id)"]
  const plan = planDiff([{ ...events, orderBy }], [{ ...extended, orderBy: [...orderBy, 'seq'] }])
  expect(plan.operations.map(op => op.type)).toEqual(['alter_table_add_column'])
})

test('a default on the new sorting column keeps the rebuild, and the CREATE keeps the default', () => {
  const old = table({ database: 'app', name: 'events', columns: [id], engine: 'MergeTree', primaryKey: ['id'], orderBy: ['id'] })
  const next = { ...old, columns: [id, { ...seq, default: 7 }], orderBy: ['id', 'seq'] }
  expect(planDiff([old], [next]).operations).toMatchObject([
    { type: 'drop_table', risk: 'danger' },
    { type: 'create_table', sql: expect.stringContaining('`seq` UInt64 DEFAULT 7') },
  ])
})
