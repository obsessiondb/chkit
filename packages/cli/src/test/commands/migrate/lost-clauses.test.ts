import { expect, test } from 'bun:test'

import { findRecreatedObjects } from '../../../commands/migrate/lost-clauses.js'

const recreated = (...files: string[]) =>
  [...findRecreatedObjects(files.map((sql, i) => ({ migration: `${i}.sql`, sql })), 'app')].map(([object, site]) => [
    object,
    `${site.migration}:${site.statement} ${site.operation}`,
  ])

test('finds objects that pending migrations replace with a new one', () => {
  expect(recreated('DROP TABLE IF EXISTS app.t SYNC;\nCREATE TABLE IF NOT EXISTS `app`.`t` (id UInt8) ENGINE = Memory;')).toEqual([
    ['app.t', '0.sql:1 DROP TABLE'],
  ])
  expect(recreated('SELECT 1; DROP TABLE app.mv SYNC;', 'CREATE MATERIALIZED VIEW mv TO app.t AS SELECT 1;')).toEqual([
    ['app.mv', '0.sql:2 DROP TABLE'],
  ])
  expect(recreated('CREATE OR REPLACE VIEW app.v AS SELECT 1;')).toEqual([['app.v', '0.sql:1 CREATE OR REPLACE VIEW']])
  expect(recreated('CREATE TABLE t_new (id UInt8) ENGINE = Memory; EXCHANGE TABLES app.t AND t_new; RENAME TABLE t_new TO t_old;')).toEqual([
    ['app.t', '0.sql:2 EXCHANGE TABLES'],
  ])
  expect(recreated('CREATE TABLE n (id UInt8) ENGINE = Memory; RENAME TABLE t TO o, n TO t;')).toEqual([['app.t', '0.sql:2 RENAME TABLE']])
})

test('ignores objects that are only dropped, created, renamed or swapped', () => {
  expect(
    recreated(
      'DROP TABLE app.a; CREATE TABLE app.b (id UInt8) ENGINE = Memory; DROP TABLE app.b; CREATE TABLE app.b (id UInt8) ENGINE = Memory;',
      'RENAME TABLE app.c TO app.d; EXCHANGE TABLES app.e AND app.f; ALTER TABLE app.g DROP COLUMN h;'
    )
  ).toEqual([])
})
