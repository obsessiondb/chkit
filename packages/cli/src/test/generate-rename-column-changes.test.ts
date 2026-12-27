import { expect, test } from 'bun:test'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'

import { formatTestDiagnostic } from './e2e-testkit.js'
import { CORE_ENTRY, createFixture, runCli } from './testkit.test'

const RENAME = 'RENAME COLUMN IF EXISTS `s` TO `s2`;'
const schema = (columns: string, extra = '') =>
  `import { schema, table } from '${CORE_ENTRY}'\nexport default schema(table({ database: 'app', name: 't', engine: 'MergeTree()', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }, ${columns}], ${extra} }))\n`

/** Plans one change with the schema hint and with the flag, which must agree, and returns the statements without `ALTER TABLE app.t `. */
async function plan(before: string, after: string, beforeExtra = '', afterExtra = '') {
  const fixture = await createFixture(schema(before, beforeExtra))
  const generate = (...args: string[]) => runCli(['generate', '--config', fixture.configPath, '--json', ...args])
  try {
    const init = generate('--migration-id', '20260101000000')
    expect(init.exitCode, formatTestDiagnostic('init', init)).toBe(0)
    await writeFile(fixture.schemaPath, schema(after, afterExtra))
    const flagged = generate('--dryrun', '--rename-column', 'app.t.s=s2')
    await writeFile(fixture.schemaPath, schema(after.replace("name: 's2',", "name: 's2', renamedFrom: 's',"), afterExtra))
    const hinted = generate('--dryrun')
    expect(hinted.exitCode, formatTestDiagnostic('generate', hinted)).toBe(0)
    const operations: Array<{ sql: string; risk: string }> = JSON.parse(hinted.stdout).operations
    expect(JSON.parse(flagged.stdout).operations).toEqual(operations)
    const written = generate('--migration-id', '20260101000001')
    expect(written.exitCode, formatTestDiagnostic('write', written)).toBe(0)
    expect(JSON.parse(generate('--dryrun').stdout).operations).toEqual([])
    return operations.map(({ sql, risk }) => `${risk}: ${sql.replaceAll('ALTER TABLE app.t ', '')}`)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}

test.each([
  ['type', "type: 'String'", "type: 'LowCardinality(String)'", ['caution: MODIFY COLUMN `s2` LowCardinality(String);']],
  ['nullable', "type: 'String'", "type: 'String', nullable: true", ['caution: MODIFY COLUMN `s2` Nullable(String);']],
  ['a new default', "type: 'String'", "type: 'String', default: 'x'", ["caution: MODIFY COLUMN `s2` String DEFAULT 'x';"]],
  ['a removed default and a type', "type: 'String', default: 'x'", "type: 'UInt64'", ['caution: MODIFY COLUMN `s2` REMOVE DEFAULT;', 'caution: MODIFY COLUMN `s2` UInt64;']],
  ['defaultKind', "type: 'String', default: 'x'", "type: 'String', defaultKind: 'MATERIALIZED', default: { expression: 'toString(id)' }", ['caution: MODIFY COLUMN `s2` String MATERIALIZED toString(id);']],
  ['codec', "type: 'String'", "type: 'String', codec: { kind: 'ZSTD', level: 3 }", ['caution: MODIFY COLUMN `s2` String CODEC(ZSTD(3));']],
  ['a removed codec', "type: 'String', codec: { kind: 'ZSTD', level: 3 }", "type: 'String'", ['caution: MODIFY COLUMN `s2` REMOVE CODEC;']],
  ['comment', "type: 'String', comment: 'a'", "type: 'String', comment: 'b'", ["safe: COMMENT COLUMN `s2` 'b';"]],
  ['a removed comment', "type: 'String', comment: 'a'", "type: 'String'", ['safe: MODIFY COLUMN `s2` REMOVE COMMENT;']],
  ['ttl', "type: 'DateTime', ttl: 's + 1'", "type: 'DateTime', ttl: 's2 + 2'", ['caution: MODIFY COLUMN `s2` DateTime TTL s2 + 2;']],
  ['a removed ttl', "type: 'DateTime', ttl: 's + 1'", "type: 'DateTime'", ['caution: MODIFY COLUMN `s2` REMOVE TTL;']],
  ['nothing else and its ttl follows', "type: 'DateTime', ttl: 's + 1'", "type: 'DateTime', ttl: 's2 + 1'", []],
  ['nothing else', "type: 'String'", "type: 'String'", []],
])('a rename also changes %s', async (_label, before, after, expected) => {
  expect(await plan(`{ name: 's', ${before} }`, `{ name: 's2', ${after} }`)).toEqual([`caution: ${RENAME}`, ...expected])
}, 30_000)

test('a dependent default that rejects the other type changes in the same ALTER as the renamed column', async () => {
  expect(await plan(
    "{ name: 's', type: 'String' }, { name: 'b', type: 'UInt64', default: { expression: 'length(s)' } }",
    "{ name: 's2', type: 'UInt64' }, { name: 'b', type: 'UInt64', default: { expression: 's2 + 1' } }",
  )).toEqual([
    `caution: ${RENAME}`,
    "caution: MODIFY COLUMN `b` UInt64 DEFAULT materialize(CAST(`s2`, 'UInt64')) + 1, MODIFY COLUMN `s2` UInt64;",
    'caution: MODIFY COLUMN `b` UInt64 DEFAULT s2 + 1;',
  ])
}, 30_000)

test('a plain rename keeps its order when the default that reads a part of the column goes away', async () => {
  expect(await plan(
    "{ name: 's', type: 'Tuple(k UInt64)' }, { name: 'b', type: 'UInt64', default: { expression: 's.k' } }",
    "{ name: 's2', type: 'Tuple(k UInt64)' }, { name: 'b', type: 'UInt64' }",
  )).toEqual(['caution: MODIFY COLUMN `b` REMOVE DEFAULT;', 'caution: MODIFY COLUMN `b` UInt64;', `caution: ${RENAME}`])
}, 30_000)

test('indexes and constraints that read the column are dropped before and added after its changes', async () => {
  const extra = (name: string) => `indexes: [{ name: 'i', expression: '${name}', type: 'minmax', granularity: 1 }], constraints: [{ name: 'c', check: "${name} != 'x'" }]`
  const sql = await plan("{ name: 's', type: 'String' }", "{ name: 's2', type: 'LowCardinality(String)' }", extra('s'), extra('s2'))
  expect(sql.map((statement) => statement.replace(/^\w+: /, '').split(' ').slice(0, 2).join(' '))).toEqual([
    'DROP CONSTRAINT', 'DROP INDEX', 'RENAME COLUMN', 'MODIFY COLUMN', 'ADD CONSTRAINT', 'ADD INDEX',
  ])
}, 30_000)

test('a stale hint does not rename onto a column the table already has', async () => {
  const fixture = await createFixture(schema("{ name: 's', type: 'String' }, { name: 's2', type: 'String' }"))
  const generate = (...args: string[]) => JSON.parse(runCli(['generate', '--config', fixture.configPath, '--json', ...args]).stdout)
  try {
    generate('--migration-id', '20260101000000')
    await writeFile(fixture.schemaPath, schema("{ name: 's2', renamedFrom: 's', type: 'LowCardinality(String)' }"))
    const { operations, warnings } = generate('--dryrun')
    expect(operations).toMatchObject([
      { type: 'alter_table_drop_column', risk: 'danger' },
      { type: 'alter_table_modify_column', risk: 'caution' },
    ])
    expect(warnings).toContain('renamedFrom on app.t.s2 is ignored because s2 already exists. This migration drops s and its data.')
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30_000)

test.each([
  ['an unsupported kind change', "{ name: 's', type: 'UInt64' }", "{ name: 's2', renamedFrom: 's', type: 'UInt64', defaultKind: 'ALIAS', default: { expression: 'id' } }",
    'column_kind_change_unsupported', 'app.t.s2 from DEFAULT to ALIAS'],
  ['a default that reads a part of the column', "{ name: 's', type: 'Tuple(k UInt64)' }, { name: 'b', type: 'UInt64', default: { expression: 's.k' } }", "{ name: 's2', renamedFrom: 's', type: 'Tuple(k UInt32)' }, { name: 'b', type: 'UInt64', default: { expression: 's2.k' } }",
    'column_rename_part_read', 'the expression of column b reads a part of it'],
  ['a plain rename of a column whose part a default keeps reading', "{ name: 's', type: 'Tuple(k UInt64)' }, { name: 'b', type: 'UInt64', default: { expression: 's.k' } }", "{ name: 's2', renamedFrom: 's', type: 'Tuple(k UInt64)' }, { name: 'b', type: 'UInt64', default: { expression: 's2.k' } }",
    'column_rename_part_read', 'the expression of column b reads a part of it'],
])('%s with a rename stops before anything is written', async (_label, before, after, code, message) => {
  const fixture = await createFixture(schema(before))
  const generate = (...args: string[]) => runCli(['generate', '--config', fixture.configPath, '--json', ...args])
  try {
    const init = generate('--migration-id', '20260101000000')
    const { snapshotFile } = JSON.parse(init.stdout)
    const snapshot = await readFile(snapshotFile, 'utf8')
    await writeFile(fixture.schemaPath, schema(after))
    const result = generate()
    expect(result.exitCode, formatTestDiagnostic('generate', result)).toBe(1)
    expect(JSON.parse(result.stdout).issues).toMatchObject([{ code, message: expect.stringContaining(message) }])
    expect(await readFile(snapshotFile, 'utf8')).toBe(snapshot)
    expect(await readdir(fixture.migrationsDir)).toHaveLength(1)
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 30_000)
