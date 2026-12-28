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
  expect(
    recreated('CREATE TABLE a2 (id UInt8) ENGINE = Memory; CREATE TABLE b2 (id UInt8) ENGINE = Memory; EXCHANGE TABLES app.a AND app.a2, app.b AND app.b2;')
  ).toEqual([
    ['app.a', '0.sql:3 EXCHANGE TABLES'],
    ['app.b', '0.sql:3 EXCHANGE TABLES'],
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

test('reads ALTER actions in parentheses, as formatQuery prints them', () => {
  expect(
    recreated('ALTER TABLE app.t (DROP PROJECTION p), (ADD PROJECTION p (SELECT id ORDER BY x)), (DROP COLUMN c), (ADD COLUMN c UInt8); ALTER TABLE app.mv (MODIFY QUERY SELECT 1);')
  ).toEqual([
    ['app.t {"projection":"p"}', '0.sql:1 DROP PROJECTION'],
    ['app.t {"column":"c"}', '0.sql:1 DROP COLUMN'],
    ['app.mv "query"', '0.sql:2 MODIFY QUERY'],
  ])
})

test('finds columns that pending migrations replace through a rename', () => {
  const x = 'app.t {"column":"x"}'
  expect(recreated('ALTER TABLE t ADD COLUMN x2 String; ALTER TABLE t DROP COLUMN x; ALTER TABLE t RENAME COLUMN x2 TO x;')).toEqual([[x, '0.sql:2 DROP COLUMN']])
  expect(recreated('ALTER TABLE t ADD COLUMN x2 String;', 'ALTER TABLE t DROP COLUMN x;', 'ALTER TABLE t (RENAME COLUMN IF EXISTS `x2` TO `x`);')).toEqual([
    [x, '1.sql:1 DROP COLUMN'],
  ])
  expect(recreated('ALTER TABLE t DROP COLUMN x, RENAME COLUMN live TO x;')).toEqual([[x, '0.sql:1 DROP COLUMN']])
  expect(recreated('ALTER TABLE t ADD COLUMN x2 String; ALTER TABLE t RENAME COLUMN x TO old, RENAME COLUMN x2 TO x; ALTER TABLE t DROP COLUMN old;')).toEqual([
    [x, '0.sql:3 DROP COLUMN'],
  ])
  expect(recreated('ALTER TABLE t RENAME COLUMN x TO y;', 'ALTER TABLE t DROP COLUMN y; ALTER TABLE t ADD COLUMN y String;')).toEqual([[x, '1.sql:1 DROP COLUMN']])
  expect(recreated('ALTER TABLE t ADD COLUMN n.b UInt8, DROP COLUMN n.a, RENAME COLUMN n.b TO n.a;')).toEqual([['app.t {"column":"n.a"}', '0.sql:1 DROP COLUMN']])
})

test('finds a live object behind a pending baseline or a new name', () => {
  const baseline = 'CREATE TABLE IF NOT EXISTS app.t (id UInt8) ENGINE = Memory;'
  expect(recreated(baseline, 'DROP TABLE IF EXISTS app.t SYNC; CREATE TABLE IF NOT EXISTS app.t (id UInt8) ENGINE = Memory;')).toEqual([['app.t', '1.sql:1 DROP TABLE']])
  expect(recreated(baseline, 'ALTER TABLE app.t DROP COLUMN IF EXISTS c; ALTER TABLE app.t ADD COLUMN IF NOT EXISTS c UInt8;')).toEqual([
    ['app.t {"column":"c"}', '1.sql:1 DROP COLUMN'],
  ])
  expect(
    recreated('RENAME TABLE IF EXISTS app.t TO app.u; ALTER TABLE app.u DROP PROJECTION IF EXISTS `p`; ALTER TABLE app.u ADD PROJECTION IF NOT EXISTS `p` (SELECT id ORDER BY x);')
  ).toEqual([['app.t {"projection":"p"}', '0.sql:2 DROP PROJECTION']])
  expect(recreated('RENAME TABLE a TO tmp, b TO a, tmp TO b; ALTER TABLE a DROP COLUMN c, ADD COLUMN c UInt8;')).toEqual([['app.b {"column":"c"}', '0.sql:2 DROP COLUMN']])
  expect(recreated('EXCHANGE TABLES a AND b; ALTER TABLE a MODIFY QUERY SELECT 1;')).toEqual([['app.b "query"', '0.sql:2 MODIFY QUERY']])
})

test('starts from the live names when an earlier run completed some statements', () => {
  const sql = 'RENAME TABLE t TO u; ALTER TABLE u DROP COLUMN c, ADD COLUMN c UInt8;'
  const find = (completed?: Set<number>, text = sql) => findReplacements([{ migration: '0.sql', sql: text, completed }], 'app').map(({ object }) => object)
  expect(find()).toEqual(['app.t'])
  expect(find(new Set([0]))).toEqual(['app.u'])
  expect(find(new Set([0, 1]))).toEqual([])
  const cutover = 'CREATE TABLE s (id UInt8) ENGINE = Memory; EXCHANGE TABLES t AND s; DROP TABLE s;'
  expect(find(new Set([0]), cutover)).toEqual(['app.t'])
  expect(find(new Set([0, 1]), cutover)).toEqual([])
})

test('names an object once when several pending cutovers replace it', () => {
  const cutover = 'CREATE TABLE IF NOT EXISTS s (id UInt8) ENGINE = Memory; EXCHANGE TABLES t AND s; DROP TABLE s;'
  expect(recreated(cutover, cutover)).toEqual([['app.t', '0.sql:3 DROP TABLE']])
})

test('ignores columns that are only renamed, swapped or dropped', () => {
  expect(
    recreated(
      'ALTER TABLE t RENAME COLUMN a TO b; ALTER TABLE t RENAME COLUMN b TO a; ALTER TABLE t ADD COLUMN b UInt8;',
      'ALTER TABLE t RENAME COLUMN c TO tmp, RENAME COLUMN d TO c, RENAME COLUMN tmp TO d;',
      'ALTER TABLE t DROP COLUMN e; ALTER TABLE t ADD COLUMN e UInt8; ALTER TABLE t DROP COLUMN e; ALTER TABLE t DROP COLUMN n.x, ADD COLUMN n.y UInt8;'
    )
  ).toEqual([])
})

test('ignores objects that are only dropped, created, renamed or swapped', () => {
  expect(
    recreated(
      'DROP TABLE app.a; CREATE TABLE app.b (id UInt8) ENGINE = Memory; DROP TABLE app.b; CREATE TABLE app.b (id UInt8) ENGINE = Memory;',
      'RENAME TABLE app.c TO app.d; EXCHANGE TABLES app.e AND app.f; ALTER TABLE app.g DROP COLUMN h;'
    )
  ).toEqual([])
})
