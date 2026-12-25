import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'

import { inspectPendingSql } from '../../../commands/migrate/pending-sql.js'

describe('inspectPendingSql', () => {
  test('returns the pending files that hold only comments or whitespace, in pending order', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chkit-empty-'))
    const files: Record<string, string> = {
      '1_real.sql': 'CREATE TABLE db.t (id UInt64) ENGINE = MergeTree ORDER BY id;\n',
      '2_stub.sql': '-- chkit-migration-format: v1\n\n-- Empty migration scaffold. Write your SQL statements below.\n',
      '3_note.sql': '/* backfill goes here */\n',
      '4_blank.sql': '\n  \n',
      '5_trailing.sql': 'SELECT 1;\n/* done */\n',
    }
    await Promise.all(Object.entries(files).map(([name, sql]) => writeFile(join(dir, name), sql, 'utf8')))

    const { emptyMigrations } = await inspectPendingSql(dir, Object.keys(files)).finally(() =>
      rm(dir, { recursive: true, force: true }),
    )

    expect(emptyMigrations).toEqual(['2_stub.sql', '3_note.sql', '4_blank.sql'])
  })
})

test('manual cluster replacements warn that each host needs a target check', async () => {
  const warnings = await warningsFor([
    'CREATE OR REPLACE VIEW app.v ON /* comment */ CLUSTER c AS SELECT 1;',
    "CREATE OR REPLACE VIEW app.v AS SELECT 'ON CLUSTER' AS label;",
    "CREATE OR REPLACE SQL SECURITY INVOKER VIEW app.v UUID '00000000-0000-4000-8000-000000000001' ON CLUSTER c AS SELECT 1;",
    'CREATE OR REPLACE SQL SECURITY INVOKER VIEW app.t AS SELECT 1;',
  ])
  expect(warnings).toHaveLength(4)
  expect(warnings[2]?.message).toContain('Verify the target on every host')
  expect(warnings[3]?.message).toEqual(warnings[1]?.message)
  expect(warnings[0]?.message).toContain('Verify the target on every host')
  expect(warnings[1]?.message).not.toContain('ON CLUSTER')
})

test('warns once per unmarked statement, including structural actions after maintenance', async () => {
  const schemaWarnings = await warningsFor([
    '-- operation: create_table key=table:db.t risk=safe',
    'CREATE TABLE db.t (id UInt64) ENGINE = MergeTree ORDER BY id;',
    "INSERT INTO db.t SELECT 1 WHERE '; DROP TABLE t' != '';",
    'ALTER TABLE db.t MATERIALIZE INDEX i, MATERIALIZE PROJECTION p, MATERIALIZE TTL;',
    'ALTER TABLE db.t UPDATE n = tuple(1, 2), v = \'x, ADD COLUMN\' WHERE 1;',
    'ALTER TABLE db.t DROP PARTITION 42;',
    '/* CREATE TABLE ignored */ SELECT $$; DROP VIEW v;$$, "ADD COLUMN";',
    '// DROP VIEW v;',
    'ALTER TABLE db.t MATERIALIZE INDEX `i, ADD COLUMN` /* , MODIFY TTL */;',
    'alter table `db`.`t` ON CLUSTER \'c\' MATERIALIZE INDEX i, ADD/**/COLUMN n UInt64, DROP COLUMN v;',
    '-- operation: alter_table_modify_ttl key=table:db.t risk=caution',
    'ALTER TABLE db.t MODIFY TTL created + INTERVAL 1 DAY;',
    'ALTER TABLE t MODIFY /* refresh */ TTL created + INTERVAL 2 DAY;',
    'CREATE OR REPLACE DICTIONARY d (id UInt64) PRIMARY KEY id SOURCE(CLICKHOUSE(PASSWORD \'secret\'));',
    'DROP MATERIALIZED VIEW v;',
    'RENAME TABLE db.t TO db.u;',
    'CREATE VIEW v AS SELECT 1;',
  ])
  expect(schemaWarnings.map(({ statement, operation }) => [statement, operation])).toEqual([
    [8, 'ADD COLUMN'],
    [10, 'MODIFY TTL'],
    [11, 'CREATE OR REPLACE DICTIONARY'],
    [12, 'DROP MATERIALIZED VIEW'],
    [13, 'RENAME TABLE'],
    [14, 'CREATE VIEW'],
  ])
  expect(JSON.stringify(schemaWarnings)).not.toContain('secret')
})

test('warns on sampling key changes, including after a maintenance action', async () => {
  const schemaWarnings = await warningsFor([
    'ALTER TABLE app.events MODIFY SAMPLE BY id;',
    'ALTER TABLE app.events REMOVE SAMPLE BY;',
    'ALTER TABLE app.events MATERIALIZE INDEX i, modify sample /* key */ by id;',
    'ALTER TABLE app.events MATERIALIZE TTL, REMOVE SAMPLE BY;',
    'ALTER TABLE app.events (MODIFY SAMPLE BY `id`);',
    'ALTER TABLE app.events (MATERIALIZE INDEX i), (REMOVE SAMPLE BY);',
    'ALTER TABLE app.events MATERIALIZE INDEX `i, REMOVE SAMPLE BY`;',
    '-- operation: sql_statement key=table:app.events risk=safe',
    'ALTER TABLE app.events MODIFY SAMPLE BY id;',
    '-- operation: sql_statement key=table:app.events risk=caution',
    'ALTER TABLE app.events (REMOVE SAMPLE BY);',
    '-- operation: create_table key=table:app.events risk=safe',
    'CREATE TABLE app.events (id UInt64) ENGINE = MergeTree ORDER BY id SAMPLE BY id;',
  ])
  expect(schemaWarnings.map(({ statement, operation }) => [statement, operation])).toEqual([
    [1, 'MODIFY SAMPLE BY'],
    [2, 'REMOVE SAMPLE BY'],
    [3, 'MODIFY SAMPLE BY'],
    [4, 'REMOVE SAMPLE BY'],
    [5, 'MODIFY SAMPLE BY'],
    [6, 'REMOVE SAMPLE BY'],
  ])
})

test('recognizes formatted ALTER actions and ALTER COLUMN without flagging formatted maintenance', async () => {
  const schemaWarnings = await warningsFor([
    'ALTER TABLE t (ADD COLUMN `x` UInt8), (DROP COLUMN y);',
    'ALTER TABLE t (MATERIALIZE INDEX i), (DROP COLUMN y);',
    'ALTER TABLE t ALTER COLUMN x TYPE UInt32;',
    'ALTER TABLE t (UPDATE x = plus(x, 1) WHERE 1), (MATERIALIZE INDEX i);',
  ])
  expect(schemaWarnings.map(({ statement, operation }) => [statement, operation])).toEqual([
    [1, 'ADD COLUMN'],
    [2, 'DROP COLUMN'],
    [3, 'ALTER COLUMN'],
  ])
})

test('ignores UDFs and database metadata but warns when a database change affects its tables', async () => {
  const schemaWarnings = await warningsFor([
    'CREATE FUNCTION double_it AS x -> x * 2;',
    'CREATE OR REPLACE FUNCTION double_it AS x -> x + x;',
    'DROP FUNCTION IF EXISTS double_it;',
    'CREATE DATABASE IF NOT EXISTS app;',
    'ALTER DATABASE app MODIFY SETTING disk = \'default\';',
    'ALTER DATABASE app MODIFY COMMENT \'app data\';',
    'ALTER TABLE app.events MODIFY COMMENT \'events\';',
    'RENAME DATABASE app TO archived;',
    'DROP DATABASE IF EXISTS archived;',
  ])
  expect(schemaWarnings.map(({ statement, operation }) => [statement, operation])).toEqual([
    [7, 'MODIFY COMMENT'],
    [8, 'RENAME DATABASE'],
    [9, 'DROP DATABASE'],
  ])
})

test('warns on view security changes without printing the definer', async () => {
  const schemaWarnings = await warningsFor([
    'ALTER TABLE app.v MODIFY SQL SECURITY INVOKER;',
    'ALTER TABLE app.v (MODIFY DEFINER = `private_user` SQL SECURITY DEFINER);',
    "SELECT 'MODIFY SQL SECURITY INVOKER', 'MODIFY DEFINER = private_user';",
  ])
  expect(schemaWarnings.map(({ statement, operation }) => [statement, operation])).toEqual([
    [1, 'MODIFY SQL SECURITY'],
    [2, 'MODIFY DEFINER'],
  ])
  expect(JSON.stringify(schemaWarnings)).not.toContain('private_user')
})

async function warningsFor(lines: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'chkit-schema-warnings-'))
  const migration = 'manual.sql'
  try {
    await writeFile(join(dir, migration), lines.join('\n'))
    const { schemaWarnings } = await inspectPendingSql(dir, [migration])
    return schemaWarnings
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
