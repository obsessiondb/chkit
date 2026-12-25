import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { generateArtifacts } from '@chkit/codegen'
import { dictionary, materializedView, planDiff, table, view } from '@chkit/core'
import { describe, expect, test } from 'bun:test'

import { applyCutovers, resolveCutoverFlags } from '../../../commands/generate/cutover.js'
import { scanDestructive } from '../../../commands/migrate/destructive.js'

function withMigrations(files: Record<string, string>): { dir: string; names: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'chkit-destructive-'))
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql)
  return { dir, names: Object.keys(files) }
}

describe('scanDestructive (#2)', () => {
  test('flags a fully hand-written migration with destructive SQL and no markers', async () => {
    const { dir, names } = withMigrations({
      '001_handwritten.sql': 'ALTER TABLE default.events DROP COLUMN email;\n',
    })
    const scan = await scanDestructive(dir, names)
    expect(scan.migrations).toEqual(['001_handwritten.sql'])
    expect(scan.operations.map((o) => o.type)).toContain('alter_table_drop_column')
    rmSync(dir, { recursive: true, force: true })
  })

  test('flags a generated migration with a risk=danger marker', async () => {
    const { dir, names } = withMigrations({
      '002_drop.sql':
        '-- operation: drop_table key=table:default.events risk=danger\nDROP TABLE default.events;\n',
    })
    const scan = await scanDestructive(dir, names)
    expect(scan.migrations).toEqual(['002_drop.sql'])
    rmSync(dir, { recursive: true, force: true })
  })

  // Regression guard: a generated migration whose DROP the planner classified as
  // non-danger (e.g. a materialized-view recreate) carries operation markers, so
  // the raw SQL scan must NOT override the planner and block it.
  test('does NOT flag a markered migration whose DROP is planner-classified non-danger', async () => {
    const { dir, names } = withMigrations({
      '003_recreate_mv.sql':
        '-- operation: drop_materialized_view key=materialized_view:default.events_mv risk=caution\n' +
        'DROP VIEW default.events_mv;\n' +
        '-- operation: create_materialized_view key=materialized_view:default.events_mv risk=safe\n' +
        'CREATE MATERIALIZED VIEW default.events_mv TO default.t AS SELECT 1;\n',
    })
    const scan = await scanDestructive(dir, names)
    expect(scan.migrations).toEqual([])
    expect(scan.operations).toEqual([])
    rmSync(dir, { recursive: true, force: true })
  })

  // A generated migration carries markers, but a destructive statement APPENDED
  // by hand (no marker) is still caught — the planner-marked statements are
  // trusted, the appended one is not.
  test('flags an unmarked destructive statement appended to a generated migration', async () => {
    const { dir, names } = withMigrations({
      '004_appended.sql':
        '-- operation: create_table key=table:default.events risk=safe\n' +
        'CREATE TABLE default.events (id UInt64) ENGINE = MergeTree ORDER BY id;\n' +
        'DROP TABLE default.legacy_events;\n',
    })
    const scan = await scanDestructive(dir, names)
    expect(scan.migrations).toEqual(['004_appended.sql'])
    expect(scan.operations.map((o) => o.type)).toEqual(['drop_table'])
    expect(scan.operations[0]?.key).toBe('default.legacy_events')
    rmSync(dir, { recursive: true, force: true })
  })

  test('lists unmarked and marked statements once each in execution order', async () => {
    const { dir, names } = withMigrations({
      '005_mixed.sql':
        'DROP TABLE default.legacy;\n' +
        '-- operation: drop_table key=table:default.old risk=danger\n' +
        'DROP TABLE default.old;\n' +
        'DROP TABLE default.extra;\n',
    })
    const scan = await scanDestructive(dir, names)
    expect(scan.migrations).toEqual(['005_mixed.sql'])
    expect(scan.operations.map(({ type, key, summary }) => ({ type, key, summary }))).toEqual([
      { type: 'drop_table', key: 'default.legacy', summary: 'unmarked destructive SQL: DROP TABLE default.legacy;' },
      { type: 'drop_table', key: 'table:default.old', summary: 'drop_table key=table:default.old risk=danger' },
      { type: 'drop_table', key: 'default.extra', summary: 'unmarked destructive SQL: DROP TABLE default.extra;' },
    ])
    rmSync(dir, { recursive: true, force: true })
  })

  // #888: a marker counts only when it describes its SQL, so the keys and the
  // SQL that generate writes must name the same objects.
  test('lists exactly the danger operations of a generated migration, under their keys', async () => {
    const database = 'if'
    const events = (name: string, orderBy: string, extra: string[] = []) =>
      table({
        database, name, engine: 'MergeTree', primaryKey: [orderBy], orderBy: [orderBy],
        columns: ['id', 'user_id', ...extra].map((column) => ({ name: column, type: 'UInt64' })),
      })
    const mirror = (as: string) => materializedView({ database, name: 'my mv.v1', to: { database, name: 'kept' }, as })
    const previousDefinitions = [
      events('kept', 'id', ['old `col`', 'old.col']),
      events('old-events.v1', 'id'),
      events('recreated', 'id'),
      events('cut over.v1', 'id'),
      view({ database: 'my.db', name: 'old view', as: 'SELECT 1 AS id' }),
      dictionary({
        database, name: 'old dict', attributes: [{ name: 'id', type: 'UInt64' }], primaryKey: ['id'],
        source: "CLICKHOUSE(TABLE 'kept')", layout: 'FLAT()', lifetime: '0',
      }),
      mirror('SELECT 1 AS id, 2 AS user_id'),
    ]
    const definitions = [
      events('kept', 'id'),
      events('recreated', 'user_id'),
      events('cut over.v1', 'user_id'),
      mirror('SELECT 3 AS id, 4 AS user_id'),
    ]
    const { plan } = applyCutovers({
      plan: planDiff(previousDefinitions, definitions),
      previousDefinitions,
      definitions,
      cutovers: resolveCutoverFlags({ cutover: ['if.cut over.v1=id'], copy: undefined, oldTable: 'drop', dropRetained: [] }),
      cluster: undefined,
      stamp: '20261024120000',
    })
    const danger = plan.operations.filter((op) => op.risk === 'danger').map(({ type, key }) => ({ type, key }))
    expect(new Set(danger.map((op) => op.type))).toEqual(
      new Set(['drop_table', 'drop_view', 'drop_dictionary', 'alter_table_drop_column'])
    )
    expect(plan.operations.map((op) => `${op.type} ${op.risk}`)).toContain('drop_materialized_view caution')

    const dir = mkdtempSync(join(tmpdir(), 'chkit-destructive-'))
    await generateArtifacts({ definitions, migrationsDir: dir, metaDir: join(dir, 'meta'), migrationId: '1', plan })
    const scan = await scanDestructive(dir, ['1_auto.sql'])
    expect(scan.operations.map(({ type, key }) => ({ type, key }))).toEqual(danger)
    rmSync(dir, { recursive: true, force: true })
  })
})
