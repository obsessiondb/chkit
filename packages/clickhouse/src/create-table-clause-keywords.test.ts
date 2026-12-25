import { describe, expect, test } from 'bun:test'

import {
  parseEngineFromCreateTableQuery,
  parseOrderByFromCreateTableQuery,
  parsePartitionByFromCreateTableQuery,
  parsePrimaryKeyFromCreateTableQuery,
  parseSettingsFromCreateTableQuery,
  parseTTLFromCreateTableQuery,
  parseUniqueKeyFromCreateTableQuery,
} from './create-table-parser.js'

// ClickHouse stores column names unquoted in the table clauses, so a column
// named like a clause keyword (`ORDER BY settings`) is a bare word there. The
// parser reads a keyword as a clause start only where ClickHouse does (#918).
// chkit-py's test_create_table_clause_keywords.py asserts the same.
const KEYWORD_COLUMNS = [
  'settings',
  'ttl',
  'comment',
  'engine',
  'primary',
  'order',
  'partition',
  'unique',
  'sample',
  'key',
  'by',
  'and',
  'like',
  'from',
  'SETTINGS',
  'TTL',
]

const COLUMN_CLAUSES = [
  { header: 'PRIMARY KEY', parse: parsePrimaryKeyFromCreateTableQuery },
  { header: 'ORDER BY', parse: parseOrderByFromCreateTableQuery },
  { header: 'PARTITION BY', parse: parsePartitionByFromCreateTableQuery },
  { header: 'UNIQUE KEY', parse: parseUniqueKeyFromCreateTableQuery },
]

const head = 'CREATE TABLE app.t (`k` UInt64) ENGINE = MergeTree '

describe('a column named after a clause keyword', () => {
  test('the issue example', () => {
    const query = `${head}ORDER BY settings SETTINGS index_granularity = 1024`
    expect(parseSettingsFromCreateTableQuery(query)).toEqual({ index_granularity: '1024' })
    expect(parseOrderByFromCreateTableQuery(query)).toBe('settings')
  })

  for (const { header, parse } of COLUMN_CLAUSES) {
    for (const column of KEYWORD_COLUMNS) {
      test(`${header} ${column}, then TTL, SETTINGS and COMMENT`, () => {
        const query = `${head}${header} ${column} TTL d + INTERVAL 1 DAY SETTINGS index_granularity = 1024 COMMENT 'c'`
        expect(parse(query)).toBe(column)
        expect(parseTTLFromCreateTableQuery(query)).toBe('d + INTERVAL 1 DAY')
        expect(parseSettingsFromCreateTableQuery(query)).toEqual({ index_granularity: '1024' })
        expect(parseEngineFromCreateTableQuery(query)).toBe('MergeTree')
      })

      test(`${header} ${column}, last in the table`, () => {
        expect(parse(`${head}${header} ${column}`)).toBe(column)
      })

      test(`${header} (a, ${column}) and ${header} a, ${column}`, () => {
        expect(parse(`${head}${header} (a, ${column}) SETTINGS index_granularity = 1`)).toBe(`(a, ${column})`)
        expect(parse(`${head}${header} a, ${column} SETTINGS index_granularity = 1`)).toBe(`a, ${column}`)
      })
    }
  }

  test('the keyword columns of every clause side by side', () => {
    const query =
      `${head}PARTITION BY settings ORDER BY ttl PRIMARY KEY comment SAMPLE BY settings ` +
      `UNIQUE KEY ttl TTL settings + INTERVAL 1 DAY SETTINGS index_granularity = 8192 COMMENT 'ok'`
    expect(parsePartitionByFromCreateTableQuery(query)).toBe('settings')
    expect(parseOrderByFromCreateTableQuery(query)).toBe('ttl')
    expect(parsePrimaryKeyFromCreateTableQuery(query)).toBe('comment')
    expect(parseUniqueKeyFromCreateTableQuery(query)).toBe('ttl')
    expect(parseTTLFromCreateTableQuery(query)).toBe('settings + INTERVAL 1 DAY')
    expect(parseSettingsFromCreateTableQuery(query)).toEqual({ index_granularity: '8192' })
  })

  test('ORDER BY order PRIMARY KEY primary', () => {
    const query = `${head}ORDER BY order PRIMARY KEY primary`
    expect(parseOrderByFromCreateTableQuery(query)).toBe('order')
    expect(parsePrimaryKeyFromCreateTableQuery(query)).toBe('primary')
  })

  test('a keyword column after a binary operator is not a clause', () => {
    const query = `${head}ORDER BY a + settings SETTINGS index_granularity = 1`
    expect(parseOrderByFromCreateTableQuery(query)).toBe('a + settings')
    expect(parseSettingsFromCreateTableQuery(query)).toEqual({ index_granularity: '1' })
  })

  test('a keyword column in a TTL expression', () => {
    const query = `${head}ORDER BY k TTL d + INTERVAL 1 DAY DELETE WHERE settings = 1 SETTINGS index_granularity = 1`
    expect(parseTTLFromCreateTableQuery(query)).toBe('d + INTERVAL 1 DAY DELETE WHERE settings = 1')
    expect(parseSettingsFromCreateTableQuery(query)).toEqual({ index_granularity: '1' })
  })

  // Table options as ClickHouse 26.3 and 26.12 print them.
  for (const [orderBy, ttl] of [
    ['NOT ttl', 'd + toIntervalDay(1)'],
    ['a AND ttl', 'd + toIntervalDay(ttl)'],
    ['k IS DISTINCT FROM ttl', 'd + toIntervalDay(1)'],
    ['k IS DISTINCT FROM and', 'd + toIntervalDay(1)'],
    ['k IS DISTINCT FROM or', 'd + toIntervalDay(1)'],
    ['engine = 1', 'd + toIntervalDay(1) GROUP BY settings, ttl SET v = max(v), comment = any(comment)'],
    ['t.settings', 'd + toIntervalDay(1) RECOMPRESS CODEC(ZSTD(3)), d + toIntervalDay(2) WHERE settings'],
    ['tags[1]', 'd + toIntervalDay(1) WHERE a IN (SELECT 1 SETTINGS max_threads = 1)'],
    ["comment LIKE 'x; SETTINGS a = 1'", String.raw`d + toIntervalDay(1) WHERE comment = 'it\'s; TTL'`],
  ] as const) {
    test(`ORDER BY ${orderBy} TTL ${ttl}`, () => {
      const query = `${head}ORDER BY ${orderBy} TTL ${ttl} SETTINGS index_granularity = 1024 COMMENT 'c;d'`
      expect(parseOrderByFromCreateTableQuery(query)).toBe(orderBy)
      expect(parseTTLFromCreateTableQuery(query)).toBe(ttl)
      expect(parseSettingsFromCreateTableQuery(query)).toEqual({ index_granularity: '1024' })
    })
  }

  test('quoted names and text are never clauses', () => {
    const query =
      `${head}ORDER BY \`settings\` /* ORDER BY x */ -- SETTINGS a = 1\n` +
      `SETTINGS index_granularity = 1 COMMENT 'ORDER BY foo SETTINGS a = 1 TTL x'`
    expect(parseOrderByFromCreateTableQuery(query)).toBe('`settings`')
    expect(parseSettingsFromCreateTableQuery(query)).toEqual({ index_granularity: '1' })
    expect(parseTTLFromCreateTableQuery(query)).toBeUndefined()
  })

  test('a settings column in a projection query does not change the table clauses', () => {
    const query =
      'CREATE TABLE app.t (`settings` UInt64, PROJECTION p (SELECT settings ORDER BY settings)) ' +
      'ENGINE = MergeTree ORDER BY settings SETTINGS index_granularity = 1024'
    expect(parseOrderByFromCreateTableQuery(query)).toBe('settings')
    expect(parseSettingsFromCreateTableQuery(query)).toEqual({ index_granularity: '1024' })
  })

  test('a trailing subscript does not swallow the next clause', () => {
    const query = `${head}ORDER BY tags[1] SETTINGS index_granularity = 8192`
    expect(parseOrderByFromCreateTableQuery(query)).toBe('tags[1]')
    expect(parseSettingsFromCreateTableQuery(query)).toEqual({ index_granularity: '8192' })
  })

  test('a map subscript in PARTITION BY ends before ORDER BY', () => {
    const query = `${head}PARTITION BY m['env'] ORDER BY id`
    expect(parsePartitionByFromCreateTableQuery(query)).toBe("m['env']")
    expect(parseOrderByFromCreateTableQuery(query)).toBe('id')
  })

  test('a keyword inside a subscript is not a clause', () => {
    const query = `${head}ORDER BY m['settings'] SETTINGS index_granularity = 8192`
    expect(parseOrderByFromCreateTableQuery(query)).toBe("m['settings']")
    expect(parseSettingsFromCreateTableQuery(query)).toEqual({ index_granularity: '8192' })
  })
})
