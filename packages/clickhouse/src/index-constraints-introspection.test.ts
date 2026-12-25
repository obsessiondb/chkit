import { describe, expect, test } from 'bun:test'

import { normalizeTextIndexSQL } from '@chkit/core'

import {
  normalizeIndexFromSystemRow,
  parseConstraintsFromCreateTableQuery,
  parseDictionaryAttributesFromCreateDictionaryQuery,
  parseDictionaryPrimaryKeyFromCreateDictionaryQuery,
  parseProjectionsFromCreateTableQuery,
} from './index.js'

function indexRow(type: string, granularity = 1) {
  return { database: 'app', table: 'vectors', name: 'idx', expr: 'embedding', type, granularity }
}

describe('skip index introspection', () => {
  test.each([
    [
      "vector_similarity('hnsw', 'cosineDistance', 4)",
      { type: 'vector_similarity', method: 'hnsw', distanceFunction: 'cosineDistance', dimensions: 4 },
    ],
    [
      "vector_similarity('hnsw', 'L2Distance', 4, 'bf16', 32, 128)",
      {
        type: 'vector_similarity', method: 'hnsw', distanceFunction: 'L2Distance', dimensions: 4,
        quantization: 'bf16', hnswMaxConnectionsPerLayer: 32, hnswCandidateListSizeForConstruction: 128,
      },
    ],
    // ClickHouse 25.3 and older take no dimensions argument.
    ["vector_similarity('hnsw', 'L2Distance')", { type: 'vector_similarity', method: 'hnsw', distanceFunction: 'L2Distance' }],
    [
      "vector_similarity('hnsw', 'cosineDistance', 'f32', 16, 64)",
      {
        type: 'vector_similarity', method: 'hnsw', distanceFunction: 'cosineDistance',
        quantization: 'f32', hnswMaxConnectionsPerLayer: 16, hnswCandidateListSizeForConstruction: 64,
      },
    ],
  ])('reads %s as a structured vector index', (type, expected) => {
    expect(normalizeIndexFromSystemRow(indexRow(type, 100_000_000))).toEqual({
      name: 'idx', expression: 'embedding', granularity: 100_000_000, ...expected,
    })
  })

  test.each([
    'sparse_grams(3, 100, 512, 1, 3, 0)',
    "vector_similarity('hnsw', 'someFutureDistance', 4)",
    "vector_similarity('hnsw', 'L2Distance', 4, 'bf16')",
    'set',
    'tokenbf_v1(256, 2)',
    "text(tokenizer = 'splitByNonAlpha', some_future_parameter = 1)",
    'hypothesis',
  ])('keeps %s verbatim as a raw index instead of rewriting it', (type) => {
    expect(normalizeIndexFromSystemRow(indexRow(type))).toEqual({
      name: 'idx', expression: 'embedding', granularity: 1, type: 'raw', rawType: type,
    })
  })

  // ObsessionDB keeps the parentheses chkit renders (`(s)`); stock ClickHouse
  // stores `s`. Pull writes the stock form from either server (#512).
  test.each([
    ['(s)', 's'],
    ['s', 's'],
    ['((a + b) * c)', '(a + b) * c'],
    ['(a + b) * c', '(a + b) * c'],
    ['(a) + (b)', '(a) + (b)'],
    ['a, b', 'a, b'],
    ["(s = ')(')", "s = ')('"],
    ["(s = '(') OR (t = ')')", "(s = '(') OR (t = ')')"],
  ])('reads the expression %s back as %s', (expr, expected) => {
    expect(normalizeIndexFromSystemRow({ ...indexRow('minmax'), expr }).expression).toBe(expected)
    const text = normalizeIndexFromSystemRow({ ...indexRow("text(tokenizer = 'splitByNonAlpha')"), expr })
    expect(text.expression).toBe(expected)
    expect(normalizeTextIndexSQL(expected)).toBe(expected)
  })

  test('still reads the structured types', () => {
    expect(normalizeIndexFromSystemRow(indexRow('set(0)'))).toMatchObject({ type: 'set', maxRows: 0 })
    expect(normalizeIndexFromSystemRow(indexRow('bloom_filter'))).toMatchObject({ type: 'bloom_filter' })
    expect(normalizeIndexFromSystemRow(indexRow('bloom_filter(0.01)'))).toMatchObject({ falsePositiveRate: 0.01 })
    expect(normalizeIndexFromSystemRow(indexRow('ngrambf_v1(3, 256, 2, 0)'))).toMatchObject({
      type: 'ngrambf_v1', ngramSize: 3, sizeBytes: 256, hashFunctions: 2, randomSeed: 0,
    })
    expect(normalizeIndexFromSystemRow(indexRow('minmax'))).toMatchObject({ type: 'minmax' })
  })
})

describe('constraint introspection', () => {
  test('reads CHECK and ASSUME constraints as ClickHouse stores them', () => {
    const query =
      "CREATE TABLE app.vectors (`id` UInt64, `embedding` Array(Float32), `s` String, INDEX e embedding TYPE vector_similarity('hnsw', 'cosineDistance', 4) GRANULARITY 100000000, CONSTRAINT dimension CHECK length(embedding) = 4, CONSTRAINT `a-b` ASSUME id > 0, CONSTRAINT c3 CHECK (s IN ('a', 'b')) AND (((id + 1) * 2) > 0)) ENGINE = MergeTree ORDER BY id SETTINGS index_granularity = 8192"
    expect(parseConstraintsFromCreateTableQuery(query)).toEqual([
      { name: 'dimension', check: 'length(embedding) = 4' },
      { name: 'a-b', assume: 'id > 0' },
      { name: 'c3', check: "(s IN ('a', 'b')) AND (((id + 1) * 2) > 0)" },
    ])
  })

  test('keeps array commas inside constraints and index projections', () => {
    const query = `CREATE TABLE app.t (
      id UInt64,
      CONSTRAINT valid CHECK [id, 1][1] > 0,
      CONSTRAINT listed CHECK id IN [1, 2],
      CONSTRAINT nested ASSUME [[id, 1], [id, 2]][1][1] > 0,
      PROJECTION array_key INDEX [id, 1][1] TYPE basic,
      PROJECTION nested_key INDEX [[id, 1], [id, 2]][1][1] TYPE basic,
      PROJECTION next_key INDEX id + 1 TYPE basic
    ) ENGINE = MergeTree ORDER BY id`
    expect(parseConstraintsFromCreateTableQuery(query)).toEqual([
      { name: 'valid', check: '[id, 1][1] > 0' },
      { name: 'listed', check: 'id IN [1, 2]' },
      { name: 'nested', assume: '[[id, 1], [id, 2]][1][1] > 0' },
    ])
    expect(parseProjectionsFromCreateTableQuery(query)).toEqual([
      { name: 'array_key', index: '[id, 1][1]', type: 'basic' },
      { name: 'nested_key', index: '[[id, 1], [id, 2]][1][1]', type: 'basic' },
      { name: 'next_key', index: 'id + 1', type: 'basic' },
    ])
  })

  test('unescapes a backtick in a quoted projection or constraint name', () => {
    // create_table_query as ClickHouse 26.3 returns it (#631); chkit-py's
    // test_create_table_parser.py asserts the same.
    const query =
      'CREATE TABLE d.t (`a` UInt8, `b` UInt8, CONSTRAINT `c\\`k` CHECK a > 0, CONSTRAINT `c k2` ASSUME b > 0, PROJECTION `p\\`x` (SELECT a ORDER BY b), PROJECTION `p y` (SELECT b ORDER BY a), PROJECTION `i\\`p` INDEX b TYPE basic) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 8192'
    expect(parseProjectionsFromCreateTableQuery(query)).toEqual([
      { name: 'p`x', query: 'SELECT a ORDER BY b' },
      { name: 'p y', query: 'SELECT b ORDER BY a' },
      { name: 'i`p', index: 'b', type: 'basic' },
    ])
    expect(parseConstraintsFromCreateTableQuery(query)).toEqual([
      { name: 'c`k', check: 'a > 0' },
      { name: 'c k2', assume: 'b > 0' },
    ])
  })

  test('reads the multi-line SHOW CREATE form', () => {
    const query = 'CREATE TABLE app.t\n(\n    `id` UInt64,\n    `s` String,\n    CONSTRAINT c CHECK length(s) > 0\n)\nENGINE = MergeTree\nORDER BY id'
    expect(parseConstraintsFromCreateTableQuery(query)).toEqual([{ name: 'c', check: 'length(s) > 0' }])
  })

  test('a table without constraints has none', () => {
    expect(parseConstraintsFromCreateTableQuery('CREATE TABLE app.t (`id` UInt64) ENGINE = MergeTree ORDER BY id')).toEqual([])
    expect(parseConstraintsFromCreateTableQuery(undefined)).toEqual([])
  })
})

describe('parsed names trim JavaScript whitespace', () => {
  // chkit-py's test_name_trim.py asserts the same (#580).
  test('projection and constraint names', () => {
    const query =
      'CREATE TABLE app.t (`id` UInt64, PROJECTION `\x85p\ufeff` (SELECT id ORDER BY id), PROJECTION `\x85ip\ufeff` INDEX id TYPE basic, CONSTRAINT `\x85c\ufeff` CHECK id > 0) ENGINE = MergeTree ORDER BY id'
    expect(parseProjectionsFromCreateTableQuery(query).map((p) => p.name)).toEqual(['\x85p', '\x85ip'])
    expect(parseConstraintsFromCreateTableQuery(query).map((c) => c.name)).toEqual(['\x85c'])
  })

  test('decodes escapes in a quoted projection name as ClickHouse does (#631, #639)', () => {
    const query =
      'CREATE TABLE d.t (`a` UInt8, PROJECTION `p\\x41` (SELECT a ORDER BY a)) ENGINE = MergeTree ORDER BY a'
    expect(parseProjectionsFromCreateTableQuery(query).map((p) => p.name)).toEqual(['pA'])
  })

  test('dictionary attribute and primary key names', () => {
    const query =
      'CREATE DICTIONARY app.d (`\x85k\ufeff` UInt64, `k2` UInt64) PRIMARY KEY k1\x85, \ufeffk2 SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)'
    expect(parseDictionaryAttributesFromCreateDictionaryQuery(query).map((a) => a.name)).toEqual(['\x85k', 'k2'])
    expect(parseDictionaryPrimaryKeyFromCreateDictionaryQuery(query)).toEqual(['k1\x85', 'k2'])
  })
})
