import { describe, expect, test } from 'bun:test'

import fixture from '../../../test/fixtures/mv-query-changes.json'
import { dictionary, materializedView, planDiff, table, view, type SchemaDefinition } from './index.js'

// #760: a new query changes the view in place unless that could fail or read another table.
// test/fixtures/mv-query-changes.json is shared with chkit-py's tests/test_mv_query_changes.py.

type View = string | { as: string; to?: string; comment?: string; refresh?: { every: string }; security?: 'DEFINER' }

interface Schema {
  tables?: Record<string, Record<string, string | { type: string; default: { expression: string } }>>
  orderBy?: Record<string, string>
  views?: Record<string, string>
  dictionary?: string
  lifetime?: string
  mvs?: Record<string, View>
}

const database = 'app'
const before = 'SELECT id FROM app.src'
const after = 'SELECT id FROM app.src WHERE id > 0'

function definitions(schema: Schema, shared: Schema = {}): SchemaDefinition[] {
  const { orderBy, dictionary: name, lifetime = '0', mvs = {} } = { ...shared, ...schema }
  return [
    ...Object.entries({ src: {}, out: {}, ...shared.tables, ...schema.tables }).map(([name, columns]) => table({
      database, name, engine: 'MergeTree', orderBy: [orderBy?.[name] ?? 'id'],
      columns: Object.entries({ id: 'UInt64', ...columns }).map(([name, type]) => typeof type === 'string' ? { name, type } : { name, ...type }),
    })),
    ...Object.entries(shared.views ?? {}).map(([name, as]) => view({ database, name, as })),
    ...(name ? [dictionary({
      database, name, attributes: [{ name: 'id', type: 'UInt64' }], primaryKey: ['id'],
      source: "HTTP(URL 'http://localhost/rows' FORMAT 'CSV')", layout: 'FLAT()', lifetime,
    })] : []),
    ...Object.entries(mvs).map(([name, mv]) => {
      const { to = 'out', security, ...rest } = typeof mv === 'string' ? { as: mv } : mv
      const definition = materializedView({ database, name, to: { database, name: to }, ...rest })
      return security ? ({ ...definition, sqlSecurity: security } as SchemaDefinition) : definition
    }),
  ]
}

const types = (old: string, next: string) =>
  planDiff(definitions({ mvs: { mv: old } }), definitions({ mvs: { mv: next } })).operations.map((op) => op.type)

describe('a materialized view whose query changes', () => {
  test.each(fixture.plans as Array<{ name: string; shared?: Schema; old?: Schema; new?: Schema; renamed?: Record<string, string>; plan: string[] }>)(
    'when $name',
    ({ shared, old, new: next, renamed = {}, plan }) => {
      const { operations } = planDiff(
        definitions({ mvs: { mv: before }, ...old }, shared),
        definitions({ mvs: { mv: after }, ...next }, shared),
        { renamed: new Map(Object.entries(renamed)) }
      )
      expect(operations.map((op) => `${op.type} ${op.key}`)).toEqual(plan)
      for (const { key, risk } of operations) {
        if (key.startsWith('materialized_view:')) expect(risk).toBe(key.endsWith(':comment') ? 'safe' : 'caution')
      }
    }
  )

  // chkit-py has no createMode for views.
  test.each([
    ['only the old query', true, ['alter_materialized_view_modify_query', 'create_view']],
    ['the new query', false, ['drop_materialized_view', 'create_view', 'create_materialized_view']],
  ] as const)('when %s reads a view that is replaced, through an unchanged view', (_name, oldReads, expected) => {
    const reader = 'SELECT id FROM app.src WHERE id IN (SELECT id FROM app.outer_view)'
    const schema = (allowed: string, mv: string) => [
      ...definitions({ tables: { permitted: {} }, mvs: { mv } }),
      view({ database, name: 'outer_view', as: 'SELECT id FROM app.allowed' }),
      view({ database, name: 'allowed', as: allowed, createMode: 'orReplace' }),
    ]
    const { operations } = planDiff(
      schema('SELECT id FROM app.permitted', oldReads ? reader : before),
      schema('SELECT id FROM app.permitted WHERE id < 101', oldReads ? before : reader)
    )
    expect(operations.map((op) => op.type)).toEqual([...expected])
  })

  describe.each(Object.entries(fixture.recreated))('%s', (_reason, queries) => {
    test.each(queries)('recreates the view for %s', (query) => {
      const recreated = ['drop_materialized_view', 'create_materialized_view']
      expect(types(before, query)).toEqual(recreated)
      expect(types(query, before)).toEqual(recreated)
    })
  })

  test.each(fixture.inPlace)('changes the view in place for %s', (query) => {
    expect(types(before, query)).toEqual(['alter_materialized_view_modify_query'])
  })
})
