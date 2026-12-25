import { expect, test } from 'bun:test'
import {
  applyOnClusterToPlan, collectDefinitionWarnings, createSnapshot, database, dictionary, materializedView, planDiff,
  rawTable, schema, table, toCreateSQL, view, type DatabaseReference,
} from './index.js'

function objects(db: DatabaseReference) {
  const target = { database: db, name: 'events' }
  const renamedFrom = { database: db, name: 'old' }
  return schema(
    table({ ...target, renamedFrom, engine: 'Memory', columns: [{ name: 'id', type: 'UInt64' }] }),
    rawTable({ database: db, name: 'raw' }),
    view({ database: db, name: 'recent', as: 'SELECT * FROM app.events' }),
    materializedView({
      database: db, name: 'copy', to: target, as: 'SELECT 1 AS id',
      refresh: { every: '1 HOUR', dependsOn: [{ database: db, name: 'source' }] },
    }),
    dictionary({
      database: db, name: 'lookup', renamedFrom, attributes: [{ name: 'id', type: 'UInt64' }],
      primaryKey: ['id'], layout: 'HASHED()', lifetime: '300', source: "CLICKHOUSE(TABLE 'events')",
    }),
  )
}

test('every database field lowers to a name, including nested references', () => {
  const app = database({ name: 'app' })
  const names = objects('app')
  const refs = objects(app)
  expect(refs).toEqual(names)
  expect(createSnapshot([app, ...refs]).definitions).toEqual(createSnapshot([app, ...names]).definitions)
  expect(planDiff(names, [app, ...refs]).operations).toEqual([])
  expect(planDiff([app, ...refs], names).operations).toEqual([])
  expect(planDiff([], names).operations.filter((op) => op.type === 'create_database')).toHaveLength(1)
})

test('one create per database precedes dependents, even with repeated exports and an empty database', () => {
  const app = database({ name: 'app', engine: 'Atomic' })
  const empty = database({ name: 'empty-db' })
  const plan = planDiff([], [...objects(app), app, empty, app])
  expect(plan.operations.slice(0, 2).map((op) => op.sql)).toEqual([
    'CREATE DATABASE IF NOT EXISTS app ENGINE = Atomic;',
    'CREATE DATABASE IF NOT EXISTS `empty-db`;',
  ])
  expect(plan.operations.filter((op) => op.type === 'create_database')).toHaveLength(2)
  expect(applyOnClusterToPlan(plan, 'cluster').operations[0]?.sql)
    .toBe("CREATE DATABASE IF NOT EXISTS app ON CLUSTER 'cluster' ENGINE = Atomic;")
  expect(planDiff([app], [app, ...objects(app)]).operations.some((op) => op.type === 'create_database')).toBe(false)
  expect(planDiff([app, empty, ...objects(app)], []).operations.every((op) => !op.sql.includes('DROP DATABASE'))).toBe(true)
  expect(planDiff([empty], []).operations).toEqual([])
})

test('overlays follow explicit and implicit sources before object creation', () => {
  const defs = [
    database({ name: 'a_overlay', engine: "Overlay('z_source', 'y_source')" }),
    database({ name: 'z_source' }),
    table({ database: 'y_source', name: 'sales', engine: 'Memory', columns: [{ name: 'id', type: 'UInt64' }] }),
    database({ name: 'b_overlay', engine: 'Overlay(z_source)' }),
  ]
  expect(planDiff([], defs).operations.map((op) => op.key)).toEqual([
    'database:y_source', 'database:z_source', 'database:a_overlay', 'database:b_overlay', 'table:y_source.sales',
  ])
})

test('database engines preserve arguments and reject malformed or conflicting declarations', () => {
  const engine = "Replicated('/path', '{shard}', '{replica}')"
  expect(toCreateSQL(database({ name: 'app', engine }))).toBe(`CREATE DATABASE IF NOT EXISTS app ENGINE = ${engine};`)
  for (const engine of ['', 'Atomic; DROP DATABASE app', 'Atomic -- comment', 'Replicated(']) {
    expect(() => planDiff([], [database({ name: 'app', engine })])).toThrow()
  }
  expect(() => planDiff([], [database({ name: ' ' })])).toThrow()
  expect(() => planDiff([], [database({ name: 'app' }), database({ name: 'app', engine })])).toThrow('server default and Replicated')
  expect(() => planDiff([], [database({ name: 'app', engine }), database({ name: 'app', engine: 'Replicated()' })]))
    .toThrow('different expressions for Replicated')
})

test('only the refreshable view database determines whether replace mode warns', () => {
  const replicated = "Replicated('/path', '{shard}', '{replica}')"
  const target = table({
    database: 'app', name: 'events', engine: 'ReplicatedMergeTree', orderBy: ['id'],
    columns: [{ name: 'id', type: 'UInt64' }],
  })
  const refresh = materializedView({
    database: 'views', name: 'copy', to: target, as: 'SELECT 1 AS id', refresh: { every: '1 HOUR' },
  })
  const warnings = (engine: string) => collectDefinitionWarnings([
    refresh, target, database({ name: 'app', engine: replicated }), database({ name: 'views', engine }),
  ])
  expect(warnings('Atomic').map((issue) => issue.code)).toEqual(['refresh_append_required_for_replicated_target'])
  expect(warnings(replicated)).toEqual([])
})

test('Overlay reads follow the first matching local source, including before a drop', () => {
  const overlay = database({ name: 'a_all', engine: "Overlay('b', c)" })
  const fields = { engine: 'Memory', columns: [{ name: 'id', type: 'UInt64' }] }
  const b = table({ ...fields, database: 'b', name: 'sales', as: 'SELECT toUInt64(42) AS id' })
  const c = table({ ...fields, database: 'c', name: 'sales', as: 'SELECT toUInt64(17) AS id' })
  const via = view({ database: 'app', name: 'recent', as: 'SELECT id FROM a_all.sales' })
  const other = table({ ...fields, database: 'b', name: 'other' })
  for (const from of ['a_all.sales', 'app.recent', "merge('a_all', '^sales$')"]) {
    const archive = table({ ...fields, database: 'app', name: 'archive', as: `SELECT id FROM ${from}` })
    const base = [overlay, via, c]
    const next = [...base, b, archive]
    for (const previous of [[], base]) {
      const keys = planDiff(previous, next).operations.map((op) => op.key)
      expect(keys).toContain('table:b.sales')
      expect(keys.indexOf('table:b.sales')).toBeLessThan(keys.indexOf('table:app.archive'))
    }
    const move = { ...b, as: archive.as }
    expect(() => planDiff(base, [overlay, via, move])).toThrow()
    expect(() => planDiff(base, [...base, move])).not.toThrow()
    const inferred = { ...archive, inferredColumns: archive.columns }
    expect(() => planDiff(base, [...base, b, inferred])).toThrow()
    expect(() => planDiff([...base, b], [...base, b, inferred])).not.toThrow()
    for (const load of [archive, inferred]) {
      expect(() => planDiff([...base, b], [...base, load])).toThrow()
    }
    expect(() => planDiff([...base, b, other], [overlay, via, b, archive])).not.toThrow()
    expect(() => planDiff(next, [...base, archive])).not.toThrow()
  }
})
