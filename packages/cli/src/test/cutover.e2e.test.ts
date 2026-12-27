import { describe, expect, test } from 'bun:test'
import assert from 'node:assert/strict'

import { planCutover, table, toCreateSQL, type TableDefinition } from '@chkit/core'

import startCases from '../../../../test/fixtures/cutover-start.json'

import {
  liveCutoverTarget,
  runRefusedAtStartScenario,
} from './cutover-scenario.js'
import { createLiveExecutor, createPrefix, getLiveEnv, quoteIdent, waitForColumn, waitForTable } from './e2e-testkit.js'

const MISTYPED = 'stores a column with another type than the schema declares'
const BASE = [
  { name: 'id', type: 'UInt64' },
  { name: 'user_id', type: 'UInt64' },
  { name: 'payload', type: 'String' },
]

// Zero-downtime cutover of a sort-key change (#202) under concurrent writers,
// against the local stack. The keep, backfill and retry scenarios live in their own files so
// `bun test --parallel` runs them beside this one. The 2-shard cluster runs
// the same scenarios in test/cluster-2shard-cutover.e2e.test.ts.
describe('generate --cutover e2e (#202)', () => {
  test('statement 1 detects a new undeclared column with the query cache enabled', async () => {
    const env = getLiveEnv()
    const database = env.clickhouseDatabase
    const name = createPrefix('cutover_cache')
    const qualified = `${quoteIdent(database)}.${quoteIdent(name)}`
    const oldDef = table({ database, name, engine: 'MergeTree', columns: [{ name: 'id', type: 'UInt64' }], orderBy: ['id'] })
    const newDef = { ...oldDef, settings: { index_granularity: 4096 } }
    const cutover = planCutover({
      oldDef, newDef, definitions: [newDef], request: { database, table: name, key: ['id'] },
      options: { copy: 'migration', oldTable: 'keep', stamp: '20261024120000' },
    })
    const start = cutover.operations[0]?.sql
    assert(start, 'expected statement 1 in the cutover plan')
    const settings = {
      use_query_cache: 1,
      query_cache_system_table_handling: 'save',
      query_cache_nondeterministic_function_handling: 'save',
    } as const
    const db = createLiveExecutor(env)
    try {
      await db.command(toCreateSQL(oldDef))
      await waitForTable(db, database, name)
      expect(await db.query(start, settings)).toHaveLength(1)
      await db.command(`ALTER TABLE ${qualified} ADD COLUMN extra UInt8`)
      await waitForColumn(db, database, name, 'extra')
      await expect(db.query(start, settings)).rejects.toThrow('stores a column that the schema does not declare')
    } finally {
      await db.command(`DROP TABLE IF EXISTS ${qualified} SYNC`)
      await db.close()
    }
  }, 60_000)

  // cityHash64 hashes both pairs alike, so the verify step after the copy would miss them.
  test('stops before it creates anything when the table stores UInt32 where the schema says UInt64', async () => {
    const target = liveCutoverTarget()
    await runRefusedAtStartScenario(target, 'cutover_uint', { columns: 'id UInt32, user_id UInt64, payload String', engine: () => target.engine }, MISTYPED)
  }, 300_000)

  // Runs the planned statements in order, with no CLI and no concurrent writers, and checks each
  // guard of a retry. The other cutover files run the CLI.
  async function runPlannedStatements(
    columns: TableDefinition['columns'],
    change: Partial<TableDefinition>,
    createSQL = (oldDef: TableDefinition) => toCreateSQL(oldDef),
  ): Promise<{ sorting_key: string; engine_full: string } | undefined> {
    const env = getLiveEnv()
    const database = env.clickhouseDatabase
    const name = createPrefix('cutover_sql')
    const qualified = `${quoteIdent(database)}.${quoteIdent(name)}`
    const oldDef = table({ database, name, engine: 'MergeTree', orderBy: ['id'], columns })
    const newDef = { ...oldDef, ...change }
    const { operations } = planCutover({
      oldDef, newDef, definitions: [newDef], request: { database, table: name, key: ['id'] },
      options: { copy: 'migration', oldTable: 'drop', stamp: '20261024120000' },
    })
    const dropGuard = operations.find(({ risk }) => risk === 'danger')?.beforeRetry
    assert(dropGuard, 'expected a guard on the drop of the old table')
    const db = createLiveExecutor(env)
    const rows = () => db.query(`SELECT count() AS n, toString(groupBitXor(cityHash64(id, user_id, payload))) AS hash FROM ${qualified}`)
    const tables = (order = 'name') =>
      db.query<{ name: string; sorting_key: string; engine_full: string }>(`SELECT name, sorting_key, engine_full FROM system.tables WHERE database = '${database}' AND startsWith(name, '${name}') ORDER BY ${order}`)
    try {
      await db.command(createSQL(oldDef))
      await db.command(`INSERT INTO ${qualified} (id, user_id, payload) SELECT number, number % 97, 'historic' FROM numbers(1000)`)
      const before = await rows()
      for (const { type, sql, beforeRetry } of operations) {
        if (beforeRetry) await db.command(beforeRetry)
        if (type === 'exchange_tables') await expect(db.command(dropGuard)).rejects.toThrow('is not the pre-cutover table')
        await db.command(sql)
        if (type === 'exchange_tables') await expect(db.command(beforeRetry ?? '')).rejects.toThrow('the EXCHANGE may already have run')
      }
      expect(await rows()).toEqual(before)
      const left = await tables()
      expect(left.map((found) => found.name)).toEqual([name])
      return left[0]
    } finally {
      for (const left of await tables("engine != 'MaterializedView'")) {
        await db.command(`DROP TABLE IF EXISTS ${quoteIdent(database)}.${quoteIdent(left.name)} SYNC`)
      }
      await db.close()
    }
  }
  const NEW_KEY = { primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] }

  test('the layout guards tell the tables apart when only index_granularity changes (#511)', async () => {
    expect((await runPlannedStatements(BASE, { settings: { index_granularity: 4096 } }))?.engine_full).toContain('index_granularity = 4096')
  })

  // Before ClickHouse 26.7 the parts of such a table attach only to a table that leaves PRIMARY KEY
  // out too, so the snapshot must copy the table's stored definition.
  test('cuts over a table created with only ORDER BY, without PRIMARY KEY (#524)', async () => {
    const created = await runPlannedStatements(BASE, NEW_KEY, ({ database, name }) =>
      `CREATE TABLE ${quoteIdent(database)}.${quoteIdent(name)} (id UInt64, user_id UInt64, payload String) ENGINE = MergeTree ORDER BY id`)
    expect(created?.sorting_key).toBe('user_id, id')
  })

  // One table with every type whose stored form or copy differs from what the schema declares.
  test('cuts over a table with types stored in another spelling, curly-quoted Nested fields (#872) and AggregateFunction columns', async () => {
    const created = await runPlannedStatements([
      ...BASE,
      // ClickHouse stores Decimal64(2) as Decimal(18, 2).
      { name: 'price', type: 'Decimal64(2)' },
      { name: 'maybe_price', type: 'Decimal64(2)', nullable: true },
      { name: 'prices', type: 'Array(Decimal64(2))' },
      { name: 'pair', type: 'Tuple(a Decimal128(4), `b c` INT)' },
      { name: 'n', type: 'Nested(“a b” UInt8, “x\\y” String, “c,d” Enum8(‘in-progress’ = 1))' },
      // defaultValueOfTypeName fails for this type on ClickHouse 26.3 (ClickHouse#102403), and so does
      // the default of an omitted column: the DEFAULT expression lets the scenario insert without it.
      {
        name: 'last',
        type: 'AggregateFunction(argMax, LowCardinality(String), DateTime)',
        default: { expression: "arrayReduce('argMaxState', [toLowCardinality('')], [toDateTime(0)])" },
      },
      // A hash table, which the copy writes in another order than the table it reads.
      {
        name: 'users',
        type: 'AggregateFunction(uniq, UInt64)',
        default: { expression: "arrayReduce('uniqState', arrayMap(i -> cityHash64(id, i), range(300)))" },
      },
    ], NEW_KEY)
    expect(created?.sorting_key).toBe('user_id, id')
  })

  // The snapshot is created AS the table, so it would take the server's state. Every refusal
  // stops at statement 1; the UInt32 scenario above shows that the CLI then creates nothing.
  // chkit-py plans the same SQL (cutover-plans.json), so only chkit runs these cases.
  test.each(startCases)('statement 1 checks $name', async ({ created, createSettings, schemaColumns, refusal }) => {
    const env = getLiveEnv()
    const database = env.clickhouseDatabase
    const name = createPrefix('cutover_start')
    const oldDef = table({
      database, name, engine: 'MergeTree', orderBy: ['id'],
      columns: [...BASE, ...(schemaColumns as TableDefinition['columns'])],
    })
    const newDef = { ...oldDef, ...NEW_KEY }
    const start = planCutover({
      oldDef, newDef, definitions: [newDef], request: { database, table: name, key: ['id'] },
      options: { copy: 'migration', oldTable: 'keep', stamp: '20261024120000' },
    }).operations[0]?.sql
    assert(start, 'expected statement 1 in the cutover plan')
    const db = createLiveExecutor(env)
    try {
      await db.command(`CREATE TABLE ${quoteIdent(database)}.${quoteIdent(name)} ${created}`, createSettings)
      await waitForTable(db, database, name)
      if (refusal) await expect(db.query(start)).rejects.toThrow(refusal)
      else expect(await db.query(start)).toHaveLength(1)
    } finally {
      await db.command(`DROP TABLE IF EXISTS ${quoteIdent(database)}.${quoteIdent(name)} SYNC`)
      await db.close()
    }
  })
})
