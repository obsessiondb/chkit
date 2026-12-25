import { expect, test } from 'bun:test'
import {
  applyOnClusterToPlan, assertViewReplacementSafe, createSnapshot, dictionary, materializedView, planDiff,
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
    expect(createSnapshot([strict]).definitions).toEqual(createSnapshot([def]).definitions)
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
  expect(createSnapshot([next]).definitions[0]).not.toHaveProperty('createMode')
  for (const previous of [[], [old]]) {
    const plan = planDiff(previous, [next])
    const changes = plan.operations.filter(op => op.type !== 'create_database')
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      type: 'create_view', risk: 'caution', warning: expect.stringContaining('overwrites'),
      sql: "CREATE OR REPLACE VIEW app.recent SQL SECURITY INVOKER COMMENT 'filtered' AS\nSELECT id FROM app.events WHERE id > 10;",
    })
    expect(() => applyOnClusterToPlan(plan, 'cluster')).toThrow('view:app.recent')
  }
  expect(planDiff([next], [next]).operations).toEqual([])
  expect(planDiff([old], [view({ ...query, createMode: 'orReplace' })]).operations).toEqual([])
  expect(planDiff([old], [{ ...next, createMode: 'strict' }]).operations.map(op => op.type)).toEqual(['drop_view', 'create_view'])
})

test('explicit loads through unchanged views and Merge tables follow a changed view', () => {
  const events = table({ ...target, columns, engine: 'MergeTree', orderBy: ['id'] })
  const outer = view({ database: 'app', name: 'outer_v', as: 'SELECT id FROM app.recent' })
  const merged = table({ database: 'app', name: 'merged', columns, engine: "Merge('app', '^recent$')" })
  for (const createMode of [undefined, 'strict', 'orReplace'] as const) {
    const recent = view({ ...query, createMode })
    const updated = view({ ...recent, as: `${query.as} WHERE id > 10` })
    for (const source of [outer, merged]) {
      const load = table({ ...events, name: 'a_load', as: `SELECT id FROM app.${source.name}` })
      const plan = planDiff([events, recent, source], [events, updated, source, load])
      const creates = plan.operations.filter(op => op.type === 'create_table' || op.type === 'create_view')
      expect(creates.map(op => op.key)).toEqual(['view:app.recent', 'table:app.a_load'])
    }
  }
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
  const cluster = 'CREATE OR REPLACE VIEW app.v ON CLUSTER c AS SELECT 1'
  await expect(assertViewReplacementSafe(db, cluster)).rejects.toThrow('-- operation:')
  await assertViewReplacementSafe(db, cluster, { manual: true })
  expect(queries).toHaveLength(2)
})

test('manual security clauses preserve view checks and materialized view replay', async () => {
  for (const clause of ['SQL SECURITY INVOKER', 'DEFINER = default SQL SECURITY DEFINER', "DEFINER user@'host'"]) {
    const sql = `CREATE OR REPLACE ${clause} VIEW app.t AS SELECT 1`
    for (const engine of [undefined, 'View', 'MergeTree']) {
      const db = { async query<T>(statement: string): Promise<T[]> {
        if (statement === 'EXISTS TABLE `app`.`t`') return JSON.parse(engine ? '[{"result":1}]' : '[{"result":0}]')
        return engine ? [{ engine } as T] : []
      } }
      const check = assertViewReplacementSafe(db, sql, { manual: true })
      if (engine === 'MergeTree') await expect(check).rejects.toThrow('found MergeTree')
      else await check
    }
  }
  const db = { async query(): Promise<never[]> { throw new Error('unexpected lookup') } }
  await assertViewReplacementSafe(db, 'CREATE OR REPLACE DEFINER = default SQL SECURITY DEFINER MATERIALIZED VIEW app.mv TO app.dst AS SELECT * FROM app.src')
})

test('manual view replacements reject ambiguous names and recognize UUID before ON CLUSTER', async () => {
  const db = { async query(): Promise<never[]> { throw new Error('unexpected lookup') } }
  await expect(assertViewReplacementSafe(db, 'CREATE OR REPLACE VIEW app.x.v AS SELECT 1')).rejects.toThrow('backticks')
  const cluster = "CREATE OR REPLACE VIEW app.v UUID '00000000-0000-4000-8000-000000000001' ON CLUSTER c AS SELECT 1"
  await expect(assertViewReplacementSafe(db, cluster)).rejects.toThrow('ON CLUSTER')
  await assertViewReplacementSafe(db, cluster, { manual: true })
})
