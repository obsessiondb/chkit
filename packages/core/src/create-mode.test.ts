import { expect, test } from 'bun:test'
import {
  applyOnClusterToPlan, assertViewReplacementSafe, dictionary, materializedView, planDiff,
  table, toCreateSQL, validateDefinitions, view,
} from './index.js'

const target = { database: 'app', name: 'events' }
const query = { database: 'app', name: 'recent', as: 'SELECT id FROM app.events' }
const columns = [{ name: 'id', type: 'UInt32' }]

test('creation policy changes no stored object and strict omits only the guard', () => {
  for (const def of [
    table({ ...target, columns, engine: 'MergeTree', orderBy: ['id'] }),
    view(query),
    materializedView({ ...query, to: target }),
    dictionary({ ...target, attributes: columns, primaryKey: ['id'], source: 'CLICKHOUSE(TABLE events)', layout: 'HASHED()', lifetime: '60' }),
  ]) {
    const strict = { ...def, createMode: 'strict' as const }
    const sql = toCreateSQL(def)
    expect(sql).toContain(' IF NOT EXISTS ')
    expect(toCreateSQL({ ...def, createMode: 'ifNotExists' })).toBe(sql)
    expect(toCreateSQL(strict)).toBe(sql.replace(' IF NOT EXISTS', ''))
    expect(planDiff([def], [strict]).operations).toEqual([])
    expect(planDiff([strict], [def]).operations).toEqual([])
    const invalid = JSON.parse(JSON.stringify({ ...def, createMode: def.kind === 'view' ? 'replace' : 'orReplace' }))
    expect(validateDefinitions([invalid])).toContainEqual(expect.objectContaining({ code: 'invalid_create_mode' }))
  }
})

test('orReplace updates the complete view in one operation and warns on first creation too', () => {
  const old = view(query)
  const next = view({ ...query, as: `${query.as} WHERE id > 10`, createMode: 'orReplace', comment: 'filtered', sqlSecurity: 'INVOKER' })
  for (const previous of [[], [old]]) {
    const plan = planDiff(previous, [next])
    const changes = plan.operations.filter(op => op.type !== 'create_database')
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      type: 'create_view', risk: 'caution', warning: expect.stringContaining('overwrites'),
      sql: "CREATE OR REPLACE VIEW app.recent SQL SECURITY INVOKER COMMENT 'filtered' AS\nSELECT id FROM app.events WHERE id > 10;",
    })
    expect(() => applyOnClusterToPlan(plan, 'cluster')).toThrow('ON CLUSTER')
  }
  expect(planDiff([next], [next]).operations).toEqual([])
  expect(planDiff([old], [view({ ...query, createMode: 'orReplace' })]).operations).toEqual([])
  expect(planDiff([old], [{ ...next, createMode: 'strict' }]).operations.map(op => op.type)).toEqual(['drop_view', 'create_view'])
})

test('replacement checks the executable target, including quoted dots, and fails closed', async () => {
  const sql = 'create /* comment */ or replace view `a.b`.`x.y` AS SELECT 1'
  const queries: string[] = []
  const db = { async query<T>(statement: string): Promise<T[]> {
    queries.push(statement)
    return JSON.parse(statement.startsWith('EXISTS') ? '[{"result":1}]' : '[]')
  } }
  await expect(assertViewReplacementSafe(db, sql)).rejects.toThrow('unverified')
  expect(queries[0]).toBe('EXISTS TABLE `a.b`.`x.y`')
  expect(queries[1]).toContain("database = 'a.b' AND name = 'x.y'")
  await expect(assertViewReplacementSafe({ query: async () => [] }, sql)).rejects.toThrow('unverified')
  await expect(assertViewReplacementSafe(db, 'CREATE OR REPLACE VIEW app.v ON CLUSTER c AS SELECT 1')).rejects.toThrow('ON CLUSTER')
})
