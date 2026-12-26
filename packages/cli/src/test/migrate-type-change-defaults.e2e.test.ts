import { describe, expect, test } from 'bun:test'

import { waitForDDLPropagation } from '@chkit/clickhouse'
import { type ColumnDefinition, materializedView, planDiff, table, type TableDefinition, toCreateSQL } from '@chkit/core'

import { createLiveExecutor, createPrefix, getLiveEnv, pollUntil, quoteIdent } from './e2e-testkit.js'
import { migrateColumnChange } from './migrate-column-change.js'

const u64 = (name: string, expression?: string): ColumnDefinition =>
  ({ name, type: 'UInt64', ...(expression === undefined ? {} : { default: { expression } }) })
const text = (name: string): ColumnDefinition => ({ name, type: 'String' })

/**
 * Applies the plan to a table with a row, writes a row that sets only the
 * first column and reads every column after each statement, and returns the
 * other columns of each row. With `viewed`, it returns what a materialized view
 * of the table wrote for that expression instead.
 */
async function migrateWhileWriting(
  label: string,
  before: ColumnDefinition[],
  after: ColumnDefinition[],
  { viewed, ...extra }: Pick<TableDefinition, 'indexes' | 'constraints' | 'projections' | 'partitionBy'> & { viewed?: string } = {}
): Promise<string[]> {
  const liveEnv = getLiveEnv()
  const executor = createLiveExecutor(liveEnv)
  const database = liveEnv.clickhouseDatabase
  const name = `${createPrefix(label)}t`
  const target = `${quoteIdent(database)}.${quoteIdent(name)}`
  const definition = (columns: ColumnDefinition[]) =>
    table({ database, name, columns: [u64('id'), ...columns], engine: 'MergeTree()', primaryKey: ['id'], orderBy: ['id'], ...extra })
  const output = `${quoteIdent(database)}.${quoteIdent(`${name}_out`)}`
  const views = viewed === undefined
    ? []
    : [materializedView({ database, name: `${name}_mv`, to: { database, name: `${name}_out` }, as: `SELECT x.id AS id, ${viewed} AS k FROM ${target} AS x` })]
  // An EPHEMERAL column can't be read.
  const readers = after.slice(1).filter((column) => column.defaultKind !== 'EPHEMERAL').map((column) => `toString(${column.name})`)
  const writeAndRead = async (id: number) => {
    await executor.command(`INSERT INTO ${target} (id, ${after[0]?.name}) VALUES (${id}, '42')`)
    const rows = await pollUntil(
      () => executor.query<{ value: string }>(
        viewed !== undefined ? `SELECT toString(k) AS value FROM ${output} ORDER BY id` : `SELECT arrayStringConcat([${readers.map((reader) => `ifNull(${reader}, 'NULL')`).join(', ')}], ',') AS value FROM ${target} ORDER BY id`
      ),
      (found) => found.length > id
    )
    return rows.map((row) => row.value)
  }
  try {
    await executor.command(toCreateSQL(definition(before)))
    await waitForDDLPropagation(executor, 'create_table', `table:${database}.${name}`)
    for (const view of views) {
      await executor.command(`CREATE TABLE ${output} (id UInt64, k UInt64) ENGINE = MergeTree ORDER BY id`)
      await waitForDDLPropagation(executor, 'create_table', `table:${database}.${name}_out`)
      await executor.command(toCreateSQL(view))
      await waitForDDLPropagation(executor, 'create_materialized_view', `materialized_view:${database}.${name}_mv`)
    }
    let rows = await writeAndRead(0)
    const { operations } = planDiff([definition(before), ...views], [definition(after), ...views])
    for (const [index, op] of operations.entries()) {
      await executor.command(op.sql)
      await waitForDDLPropagation(executor, op.type, op.key, { statement: op.sql })
      rows = await writeAndRead(index + 1)
    }
    return rows
  } finally {
    if (viewed !== undefined) {
      await executor.command(`DROP VIEW IF EXISTS ${quoteIdent(database)}.${quoteIdent(`${name}_mv`)}`)
      await executor.command(`DROP TABLE IF EXISTS ${output}`)
    }
    await executor.command(`DROP TABLE IF EXISTS ${target}`)
    await executor.close()
  }
}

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
    const rows = await migrateWhileWriting(label, before, after)
    expect(rows).toEqual([stored, ...rows.slice(1).map(() => inserted)])
  }, 120_000)

  const nullable = (defaultKind: ColumnDefinition['defaultKind']) => ({
    label: `null${defaultKind?.toLowerCase()}`,
    before: [text('a'), { name: 'z', type: 'Nullable(String)' }, { ...u64('t', 'length(toString(a))'), defaultKind }],
    after: [u64('a'), u64('z', '0'), { ...u64('t', 'a + z'), defaultKind }],
    inserted: '0,42',
  })
  const removed = (defaultKind: ColumnDefinition['defaultKind']) => ({
    label: `removed${defaultKind?.toLowerCase()}`,
    before: [u64('w'), { ...u64('a', 'intDiv(100, b)'), defaultKind }, u64('b', '10')],
    after: [u64('w'), { ...u64('a', 'b + 1'), defaultKind }, { name: 'b', type: 'Int32' }],
    inserted: '1,0',
  })
  const indirect = (defaultKind: ColumnDefinition['defaultKind']) => ({
    label: `indirect${defaultKind?.toLowerCase()}`,
    before: [u64('w'), { ...u64('a', 'intDiv(100, x)'), defaultKind }, u64('b'), u64('m', 'length(toString(b))'), u64('x', 'm')],
    after: [
      u64('w'),
      { ...u64('a', 'x + 1'), defaultKind },
      text('b'),
      u64('m', 'length(toString(b))'),
      { name: 'x', type: 'Int32', default: { expression: 'm' } },
    ],
    inserted: '1,,0,0',
  })
  // An omitted `b` is 0 before its type change and '' after it, never '0'.
  const twoTypes = (defaultKind: ColumnDefinition['defaultKind']) => ({
    label: `twotypes${defaultKind?.toLowerCase()}`,
    before: [{ name: 'a', type: 'UInt32' }, u64('b'), { ...u64('t', 'a'), defaultKind }],
    after: [u64('a'), text('b'), { ...u64('t', 'a + intDiv(100, 1 - length(b))'), defaultKind }],
    inserted: ',142',
  })
  const kinds = ['DEFAULT', 'MATERIALIZED', 'ALIAS'] as const
  test.each<{ label: string; before: ColumnDefinition[]; after: ColumnDefinition[]; inserted: string }>([
    ...kinds.map(nullable),
    ...kinds.map(removed),
    ...kinds.map(indirect),
    // An ALIAS would also read the rows stored as 0, which are '0' now.
    ...kinds.slice(0, 2).map(twoTypes),
    {
      label: 'crossed',
      before: [u64('s'), { ...text('b'), default: { expression: 'toString(s)' } }, u64('c', 's + 1'), u64('d', 'length(b)')],
      after: [
        text('s'),
        { name: 'b', type: 'LowCardinality(String)', default: { expression: "concat(toString(s), '1')" } },
        u64('c', 'd + 1'),
        { name: 'd', type: 'Int32', default: { expression: '5' } },
      ],
      inserted: '421,6,5',
    },
    {
      label: 'newdefault',
      before: [text('a'), { ...text('b'), default: { expression: "''" } }, u64('c', '0'), u64('t', 'length(toString(a))')],
      after: [u64('a'), { ...text('b'), default: { expression: "'0'" } }, u64('c', '10'), u64('t', 'intDiv(a, c) + toUInt64(b)')],
      inserted: '0,10,4',
    },
    {
      label: 'ephemeral',
      before: [text('a'), { ...text('s'), defaultKind: 'EPHEMERAL' }, u64('t', 'length(toString(a))')],
      after: [u64('a'), { ...u64('s'), defaultKind: 'EPHEMERAL' }, u64('t', 'a + s')],
      inserted: '42',
    },
    {
      label: 'oldread',
      before: [text('a'), { ...text('s'), default: { expression: "'7'" } }, u64('t', 'length(a) + length(s)')],
      after: [u64('a'), u64('s', '0'), u64('t', 'length(toString(a))')],
      inserted: '0,2',
    },
  ])('$label: every write and read works while the migration runs', async ({ label, before, after, inserted }) => {
    expect((await migrateWhileWriting(label, before, after)).at(-1)).toBe(inserted)
  }, 120_000)

  // `x + b` is 0, which intDiv rejects, if `x` changes before `b`.
  const divided = 'intDiv(100, x + b)'
  test.each<{ label: string; reader: Parameters<typeof migrateWhileWriting>[3]; inserted: string }>([
    { label: 'index', reader: { indexes: [{ name: 'i', expression: divided, type: 'minmax', granularity: 1 }] }, inserted: '3,0,2' },
    { label: 'constraint', reader: { constraints: [{ name: 'c', check: `${divided} > 0` }] }, inserted: '3,0,2' },
    { label: 'projection', reader: { projections: [{ name: 'p', query: `SELECT id, ${divided} ORDER BY id` }] }, inserted: '3,0,2' },
    { label: 'partition', reader: { partitionBy: divided }, inserted: '3,0,2' },
    // The view names the table `x`, like the column.
    { label: 'matview', reader: { viewed: 'intDiv(100, x.x + x.b)' }, inserted: '33' },
    { label: 'matcher', reader: { viewed: "intDiv(100, plus(COLUMNS('^(x|b)$')))" }, inserted: '33' },
  ])('$label: an expression outside the columns accepts every write while the migration runs', async ({ label, reader, inserted }) => {
    const before = [u64('a'), u64('b', '0'), u64('x', '1'), u64('z', 'length(toString(a))')]
    const after = [text('a'), u64('b', 'length(toString(a)) + 1'), u64('x', '0'), u64('z', 'length(a) + x')]
    expect((await migrateWhileWriting(`fixed${label}`, before, after, reader)).at(-1)).toBe(inserted)
  }, 120_000)

  test('a type changes with its DEFAULT while a materialized view reads every column', async () => {
    const rows = await migrateWhileWriting('viewed', [text('a'), u64('x', 'length(a)')], [u64('a'), u64('x', 'a + 1')], { viewed: 'length(toString(a)) + x' })
    expect(rows).toEqual(['4', ...rows.slice(1).map(() => '45')])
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
