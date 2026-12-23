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

test('warns once per unmarked statement, including structural actions after maintenance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chkit-schema-warnings-'))
  const migration = 'mixed.sql'
  await writeFile(join(dir, migration), [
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
  ].join('\n'))

  const { schemaWarnings } = await inspectPendingSql(dir, [migration]).finally(() =>
    rm(dir, { recursive: true, force: true }),
  )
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
