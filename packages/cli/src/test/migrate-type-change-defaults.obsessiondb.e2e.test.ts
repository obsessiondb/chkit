import { describe, expect, test } from 'bun:test'

import { waitForDDLPropagation } from '@chkit/clickhouse'
import { materializedView, planDiff, table, toCreateSQL } from '@chkit/core'

import { columnOf, otherReaders, typeChanges } from '../../../../test/fixtures/type-change-defaults'
import { createLiveExecutor, createPrefix, getLiveEnv, pollUntil, quoteIdent } from './e2e-testkit.js'
import { migrateColumnChange } from './migrate-column-change.js'

/**
 * Applies the plan to a table with a row, each statement twice unless it is a
 * REMOVE. After each, it writes a row that sets only the first column and
 * reads every column. Returns the distinct rows, or with a `view` what that
 * materialized view of the table wrote.
 */
async function migrateWhileWriting(
  { before, after, value = "'42'" }: Pick<(typeof typeChanges)[number], 'before' | 'after' | 'value'>,
  { table: extra = {}, view }: Omit<(typeof otherReaders)[number], 'label'> = {}
): Promise<string[]> {
  const liveEnv = getLiveEnv()
  const executor = createLiveExecutor(liveEnv)
  const database = liveEnv.clickhouseDatabase
  const name = `${createPrefix('typechange')}t`
  const quoted = (suffix = '') => `${quoteIdent(database)}.${quoteIdent(`${name}${suffix}`)}`
  const definition = (columns: string[]) =>
    table({ database, name, columns: ['id UInt64', ...columns].map(columnOf), engine: 'MergeTree()', primaryKey: ['id'], orderBy: ['id'], ...extra })
  const views = view === undefined
    ? []
    : [materializedView({ database, name: `${name}_mv`, to: { database, name: `${name}_out` }, as: view.replace('TABLE', quoted()) })]
  const [first, ...others] = after.map(columnOf)
  // An EPHEMERAL column can't be read.
  const values = others.filter((column) => column.defaultKind !== 'EPHEMERAL').map((column) => `ifNull(toString(${quoteIdent(column.name)}), 'NULL')`)
  const result = view === undefined ? `SELECT arrayStringConcat([${values.join(', ')}], ',') AS row FROM ${quoted()} ORDER BY id SETTINGS select_sequential_consistency = 1` : `SELECT toString(k) AS row FROM ${quoted('_out')} ORDER BY id SETTINGS select_sequential_consistency = 1`
  const everyColumn = `SELECT * FROM ${quoted(view === undefined ? '' : '_out')} SETTINGS asterisk_include_alias_columns = 1, asterisk_include_materialized_columns = 1, select_sequential_consistency = 1`
  // Each read below may land on the server that did not take the write.
  let written = 0
  const writeAndRead = async () => {
    await executor.command(`INSERT INTO ${quoted()} (id, ${quoteIdent(first?.name ?? '')}) VALUES (${written++}, ${value})`)
    await pollUntil(() => executor.query(everyColumn), (rows) => rows.length >= written)
  }
  try {
    await executor.command(toCreateSQL(definition(before)))
    await waitForDDLPropagation(executor, 'create_table', `table:${database}.${name}`)
    for (const definition of views) {
      await executor.command(`CREATE TABLE ${quoted('_out')} (id UInt64, k UInt64) ENGINE = MergeTree ORDER BY id`)
      await waitForDDLPropagation(executor, 'create_table', `table:${database}.${name}_out`)
      await executor.command(toCreateSQL(definition))
      await waitForDDLPropagation(executor, 'create_materialized_view', `materialized_view:${database}.${name}_mv`)
    }
    await writeAndRead()
    for (const op of planDiff([definition(before), ...views], [definition(after), ...views]).operations) {
      for (const _attempt of op.sql.includes(' REMOVE ') ? [1] : [1, 2]) {
        await executor.command(op.sql)
        await waitForDDLPropagation(executor, op.type, op.key, { statement: op.sql })
        await writeAndRead()
      }
    }
    return [...new Set((await executor.query<{ row: string }>(result)).map(({ row }) => row))]
  } finally {
    if (view !== undefined) {
      await executor.command(`DROP VIEW IF EXISTS ${quoted('_mv')}`)
      await executor.command(`DROP TABLE IF EXISTS ${quoted('_out')}`)
    }
    await executor.command(`DROP TABLE IF EXISTS ${quoted()}`)
    await executor.close()
  }
}

// ClickHouse rejects a type change while an expression needs the old type, and
// an expression that needs a type the column doesn't have yet, with code 43.
describe('@chkit/cli migrate changes a column type together with the DEFAULTs that read it (#927)', () => {
  test.concurrent.each(typeChanges.filter(({ rows }) => rows !== undefined))('$label: every statement repeats, and every write and read works', async (change) => {
    expect(await migrateWhileWriting(change)).toEqual(change.rows ?? [])
  }, 120_000)

  test.concurrent.each(otherReaders)('$label: an expression outside the columns accepts every write', async ({ table, view }) => {
    const change = typeChanges.find(({ label }) => label === 'columns read by a third expression')
    if (change === undefined) throw new Error('missing fixture case')
    expect(await migrateWhileWriting(change, { table, view })).toEqual(view === undefined ? (change.rows ?? []) : ['100', '33'])
  }, 120_000)

  test('a type change whose key order closes a temporary cycle applies with the CLI', async () => {
    await migrateColumnChange({
      label: 'typecycle',
      before: "{ name: 'a', type: 'String' }, { name: 'b', type: 'UInt64', default: { expression: 'c' } }, { name: 'c', type: 'UInt64', default: { expression: 'length(a)' } }, { name: 'x', type: 'UInt64', default: { expression: 'length(a)' } }",
      after: "{ name: 'a', type: 'UInt64', default: { expression: 'b' } }, { name: 'b', type: 'UInt64', default: { expression: 'z' } }, { name: 'c', type: 'UInt64', default: { expression: 'id' } }, { name: 'x', type: 'UInt64', default: { expression: 'length(toString(a))' } }, { name: 'z', type: 'UInt64' }",
      order: [
        'MODIFY COLUMN `c` UInt64 DEFAULT id;',
        "MODIFY COLUMN `a` UInt64 DEFAULT b, MODIFY COLUMN `x` UInt64 DEFAULT length(toString(materialize(CAST(`a`, 'UInt64'))));",
        'ADD COLUMN IF NOT EXISTS `z` UInt64;',
        'MODIFY COLUMN `b` UInt64 DEFAULT z;',
      ],
      columns: ['a', 'b', 'c', 'id', 'x', 'z'],
    })
  }, 120_000)
})
