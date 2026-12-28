import { describe, expect, test } from 'bun:test'

import { buildIntrospectedTables, type SystemColumnRow } from './index.js'
import { readViewHeader } from './view-header.js'

describe('unmanaged clauses', () => {
  test('reports what is left of each column after its name, type, default and the clauses with a field', () => {
    const { clauses, ttls } = tableClauses(
      '`ttl` DateTime, ' +
        "`plain` Enum8('TTL' = 1) DEFAULT 'TTL' COMMENT 'it\\'s TTL x' CODEC(ZSTD(1)), " +
        '`reads_ttl` DateTime DEFAULT ttl CODEC(Delta(4), LZ4), ' +
        '`both` DateTime MATERIALIZED ttl TTL ttl + toIntervalDay(1), ' +
        '`grouped` UInt8 TTL (ttl + 1) + toIntervalDay(1) SETTINGS (min_compress_block_size = 1024), ' +
        '`bare` UInt8 EPHEMERAL TTL ttl, ' +
        "`explicit` String EPHEMERAL defaultValueOfTypeName('String'), " +
        "`unread` UInt8 DEFAULT if(ttl, 1, 2) STATISTICS(uniq), " +
        "`every` String DEFAULT 'x' COMMENT 'c' CODEC(NONE) STATISTICS(tdigest, uniq) TTL ttl SETTINGS (a = 1, b = 2), " +
        '`future` String FOO bar(1), ' +
        'INDEX i plain TYPE set(1) GRANULARITY 1, CONSTRAINT c CHECK ttl > 0, ' +
        'PROJECTION p (SELECT ttl ORDER BY plain), ' +
        'PROJECTION q (SELECT ttl ORDER BY plain) WITH SETTINGS (index_granularity = 1024), ' +
        'PROJECTION r INDEX (type, ttl) TYPE basic, ' +
        'PROJECTION s INDEX type TYPE basic WITH SETTINGS (index_granularity = 1024)',
      {
        ttl: '',
        plain: "'TTL'",
        reads_ttl: 'ttl',
        both: 'ttl',
        grouped: '',
        bare: "defaultValueOfTypeName('UInt8')",
        explicit: "defaultValueOfTypeName('String')",
        unread: 'another',
        every: "'x'",
        future: '',
      }
    )
    expect(ttls).toEqual([
      ['both', 'ttl + toIntervalDay(1)'],
      ['grouped', '(ttl + 1) + toIntervalDay(1)'],
      ['bare', 'ttl'],
      ['every', 'ttl'],
    ])
    expect(clauses).toEqual([
      ['grouped', 'SETTINGS', 'SETTINGS (min_compress_block_size = 1024)'],
      ['unread', 'STATISTICS', 'STATISTICS(uniq)'],
      ['every', 'STATISTICS', 'STATISTICS(tdigest, uniq)'],
      ['every', 'SETTINGS', 'SETTINGS (a = 1, b = 2)'],
      ['future', 'FOO', 'FOO bar(1)'],
      ['q', 'WITH SETTINGS', 'WITH SETTINGS (index_granularity = 1024)'],
      ['s', 'WITH SETTINGS', 'WITH SETTINGS (index_granularity = 1024)'],
    ])
  })

  test('reads a projection apart from its settings', () => {
    const [table] = buildIntrospectedTables(
      [tableRow('`id` UInt8, PROJECTION p (SELECT id ORDER BY id) WITH SETTINGS (index_granularity = 1024), PROJECTION i INDEX id TYPE basic WITH SETTINGS (index_granularity = 1024)')],
      [],
      []
    )
    expect(table?.projections).toEqual([{ name: 'p', query: 'SELECT id ORDER BY id' }, { name: 'i', index: 'id', type: 'basic' }])
  })

  test('reads the alias list of a view as names', () => {
    expect(readViewHeader('CREATE VIEW app.v (`a` UInt64, `b c` DateTime) (a, `b c`) AS SELECT id AS a, ts AS `b c` FROM app.src').unmanaged).toEqual([])
  })

  test('reads the clauses of a view and keeps the ones chkit does not know', () => {
    expect(
      readViewHeader(
        "CREATE MATERIALIZED VIEW app.mv REFRESH EVERY 1 DAY OFFSET 2 HOUR 5 MINUTE RANDOMIZE FOR 1 HOUR DEPENDS ON app.a, app.`b c` SETTINGS refresh_retries = -1, x = '200' APPEND TO app.t (`id` UInt64 COMMENT 'c', `TTL` String) FOO bar (1) DEFINER = default SQL SECURITY DEFINER COMMENT 'EMPTY' AS SELECT 1 LIMIT 1 SETTINGS max_threads = 1"
      )
    ).toEqual({
      security: { definer: 'default', sqlSecurity: 'DEFINER' },
      refresh: {
        every: '1 DAY',
        offset: '2 HOUR 5 MINUTE',
        randomize: '1 HOUR',
        dependsOn: [{ database: 'app', name: 'a' }, { database: 'app', name: 'b c' }],
        settings: { refresh_retries: -1, x: '200' },
        append: true,
      },
      unmanaged: [
        { column: 'id', clause: 'COMMENT', sql: "COMMENT 'c'" },
        { clause: 'FOO', sql: 'FOO bar (1)' },
      ],
    })
  })
})

function tableRow(columnList: string) {
  return {
    database: 'app',
    name: 't',
    engine: 'MergeTree',
    create_table_query: `CREATE TABLE app.t (${columnList}) ENGINE = MergeTree ORDER BY tuple() SETTINGS index_granularity = 8192`,
  }
}

function tableClauses(columnList: string, defaults: Record<string, string>) {
  const columns = Object.entries(defaults).map(
    ([name, default_expression], position): SystemColumnRow => ({ database: 'app', table: 't', name, type: 'String', default_kind: 'DEFAULT', default_expression, position })
  )
  const [table] = buildIntrospectedTables([tableRow(columnList)], columns, [])
  return {
    clauses: table?.unmanagedClauses?.map(({ column, projection, clause, sql }) => [column ?? projection, clause, sql]),
    ttls: table?.columns.flatMap(({ name, ttl }) => (ttl ? [[name, ttl]] : [])),
  }
}
