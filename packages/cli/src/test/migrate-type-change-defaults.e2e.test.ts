import { describe, expect, test } from 'bun:test'

import { waitForDDLPropagation } from '@chkit/clickhouse'
import { type ColumnDefinition, planDiff, table, toCreateSQL } from '@chkit/core'

import { createLiveExecutor, createPrefix, getLiveEnv, pollUntil, quoteIdent } from './e2e-testkit.js'
import { migrateColumnChange } from './migrate-column-change.js'

const u64 = (name: string, expression?: string): ColumnDefinition =>
  ({ name, type: 'UInt64', ...(expression === undefined ? {} : { default: { expression } }) })
const text = (name: string): ColumnDefinition => ({ name, type: 'String' })

// ClickHouse rejects a type change while an expression needs the old type, and
// an expression that needs a type the column doesn't have yet, with code 43.
describe('@chkit/cli migrate changes a column type together with the DEFAULTs that read it (#927)', () => {
  test.each<{ label: string; before: ColumnDefinition[]; after: ColumnDefinition[]; stored: string; inserted: string }>([
    { label: 'oldtype', before: [text('a'), u64('x', 'length(a)')], after: [u64('a'), u64('x', 'length(toString(a))')], stored: '2', inserted: '2' },
    { label: 'newtype', before: [text('a'), u64('x', 'length(toString(a))')], after: [u64('a'), u64('x', 'a + 1')], stored: '2', inserted: '43' },
    { label: 'bothtypes', before: [text('a'), u64('x', 'length(a)')], after: [u64('a'), u64('x', 'a + 1')], stored: '2', inserted: '43' },
    {
      label: 'mixed',
      before: [text('a'), u64('x', 'length(a)'), u64('y', 'length(toString(a))')],
      after: [u64('a'), u64('x', 'length(toString(a))'), u64('y', 'a + 1')],
      stored: '2,2',
      inserted: '2,43',
    },
  ])('$label: every row keeps or gets its value while the migration runs', async ({ label, before, after, stored, inserted }) => {
    const liveEnv = getLiveEnv()
    const executor = createLiveExecutor(liveEnv)
    const database = liveEnv.clickhouseDatabase
    const name = `${createPrefix(label)}t`
    const target = `${quoteIdent(database)}.${quoteIdent(name)}`
    const definition = (columns: ColumnDefinition[]) =>
      table({ database, name, columns: [u64('id'), ...columns], engine: 'MergeTree()', primaryKey: ['id'], orderBy: ['id'] })
    try {
      await executor.command(toCreateSQL(definition(before)))
      await waitForDDLPropagation(executor, 'create_table', `table:${database}.${name}`)
      await executor.command(`INSERT INTO ${target} (id, a) VALUES (0, '42')`)
      const { operations } = planDiff([definition(before)], [definition(after)])
      for (const [index, op] of operations.entries()) {
        await executor.command(op.sql)
        await waitForDDLPropagation(executor, op.type, op.key, { statement: op.sql })
        await executor.command(`INSERT INTO ${target} (id, a) VALUES (${index + 1}, '42')`)
      }
      const readers = after.slice(1).map((column) => `toString(${column.name})`)
      const rows = () =>
        executor.query<{ id: number; value: string }>(
          `SELECT toUInt32(id) AS id, arrayStringConcat([${readers.join(', ')}], ',') AS value FROM ${target} ORDER BY id`
        )
      expect(await pollUntil(rows, (found) => found.length > operations.length)).toEqual([
        { id: 0, value: stored },
        ...operations.map((_, index) => ({ id: index + 1, value: inserted })),
      ])
    } finally {
      await executor.command(`DROP TABLE IF EXISTS ${target}`)
      await executor.close()
    }
  }, 120_000)

  test('a type change whose key order closes a temporary cycle applies with the CLI', async () => {
    await migrateColumnChange({
      label: 'typecycle',
      before: "{ name: 'a', type: 'String' }, { name: 'b', type: 'UInt64', default: { expression: 'c' } }, { name: 'c', type: 'UInt64', default: { expression: 'length(a)' } }, { name: 'x', type: 'UInt64', default: { expression: 'length(a)' } }",
      after: "{ name: 'a', type: 'UInt64', default: { expression: 'b' } }, { name: 'b', type: 'UInt64', default: { expression: 'z' } }, { name: 'c', type: 'UInt64', default: { expression: 'id' } }, { name: 'x', type: 'UInt64', default: { expression: 'length(toString(a))' } }, { name: 'z', type: 'UInt64' }",
      order: [
        'MODIFY COLUMN `c` UInt64 DEFAULT id;',
        'MODIFY COLUMN `a` UInt64 DEFAULT b, MODIFY COLUMN `x` UInt64 DEFAULT length(toString(a));',
        'ADD COLUMN IF NOT EXISTS `z` UInt64;',
        'MODIFY COLUMN `b` UInt64 DEFAULT z;',
      ],
      columns: ['a', 'b', 'c', 'id', 'x', 'z'],
    })
  }, 120_000)
})
