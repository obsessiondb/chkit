import { expect, test } from 'bun:test'

import { findReplacements } from '../../../commands/migrate/lost-clauses.js'

const recreated = (...files: string[]) =>
  [...findReplacements(files.map((sql, i) => ({ migration: `${i}.sql`, sql })), 'app')].map(({ object, part, site }) => [
    part ? `${object} ${JSON.stringify(part)}` : object,
    `${site.migration}:${site.statement} ${site.operation}`,
  ])

test('finds objects that pending migrations replace with a new one', () => {
  expect(recreated('DROP TABLE IF EXISTS app.t SYNC;\nCREATE TABLE IF NOT EXISTS `app`.`t` (id UInt8) ENGINE = Memory;')).toEqual([
    ['app.t', '0.sql:1 DROP TABLE'],
  ])
  expect(recreated('DROP TABLE a, app.b; CREATE TABLE a (id UInt8) ENGINE = Memory; CREATE TABLE b (id UInt8) ENGINE = Memory;')).toEqual([
    ['app.a', '0.sql:1 DROP TABLE'],
    ['app.b', '0.sql:1 DROP TABLE'],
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

test('finds parts of a live object that pending migrations replace in place', () => {
  expect(
    recreated(
      'ALTER TABLE app.t DROP PROJECTION IF EXISTS `p`; ALTER TABLE app.t DROP PROJECTION q, DROP COLUMN c;',
      'ALTER TABLE t ADD PROJECTION IF NOT EXISTS `p` (SELECT id ORDER BY id); ALTER TABLE t ADD COLUMN c UInt8, ADD COLUMN d UInt8; ALTER TABLE mv MODIFY QUERY SELECT 1;'
    )
  ).toEqual([
    ['app.t {"projection":"p"}', '0.sql:1 DROP PROJECTION'],
    ['app.t {"column":"c"}', '0.sql:2 DROP COLUMN'],
    ['app.mv "query"', '1.sql:3 MODIFY QUERY'],
  ])
  expect(recreated('ALTER TABLE mv MODIFY QUERY SELECT 1; DROP VIEW mv; CREATE VIEW mv AS SELECT 1; ALTER TABLE mv MODIFY QUERY SELECT 2;')).toEqual([
    ['app.mv', '0.sql:2 DROP VIEW'],
  ])
})

test('ignores objects that are only dropped, created, renamed or swapped', () => {
  expect(
    recreated(
      'DROP TABLE app.a; CREATE TABLE app.b (id UInt8) ENGINE = Memory; DROP TABLE app.b; CREATE TABLE app.b (id UInt8) ENGINE = Memory;',
      'RENAME TABLE app.c TO app.d; EXCHANGE TABLES app.e AND app.f; ALTER TABLE app.g DROP COLUMN h;'
    )
  ).toEqual([])
})
