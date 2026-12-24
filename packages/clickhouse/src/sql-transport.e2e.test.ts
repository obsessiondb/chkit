import { expect, test } from 'bun:test'

import { renderDefault } from '@chkit/core'

import { parseDictionaryAttributesFromCreateDictionaryQuery, parseDictionarySettingsFromCreateDictionaryQuery } from './create-dictionary-parser.js'
import { listDictionaryDetails } from './dictionary-details.js'
import { canonicalizeSqlFragments } from './canonicalize.js'
import { createLiveExecutor, createPrefix, dropDatabase, getLiveEnv, waitForDictionary, waitForTable, waitForView } from './e2e-testkit.js'
import { listNonTableRows, listViewDetails } from './view-details.js'

test('listTableDetails preserves partition literal bytes across JSON', async () => {
  const db = createLiveExecutor(getLiveEnv())
  const database = createPrefix('partition_bytes')
  const literals = {
    binary_ff: "'\\xFF'",
    binary_fe: "'\\xFE'",
    replacement: "'�'",
    unicode: "'café🌱'",
    mixed: "'é\\xE2\\x82�🌱\\\\\\xFF'",
  }
  try {
    await db.command(`CREATE DATABASE ${database}`)
    for (const [name, literal] of Object.entries(literals)) {
      await db.command(`CREATE TABLE ${database}.${name} (id UInt32, s String)
        ENGINE = MergeTree PARTITION BY s = ${literal} ORDER BY id`)
      await waitForTable(db, database, name)
    }
    const tables = await db.listTableDetails([database])
    expect(tables).toHaveLength(Object.keys(literals).length)
    for (const [name, literal] of Object.entries(literals)) {
      const partition = tables.find((table) => table.name === name)?.partitionBy
      expect(partition).toBe(`s = ${literal}`)
      expect(await db.query(`WITH ${literal} AS s SELECT ${partition} AS matches`)).toEqual([{ matches: 1 }])
    }
  } finally {
    await dropDatabase(db, database)
    await db.close()
  }
}, 60_000)

test('pull and drift preserve ordinary and materialized view literals through formatting', async () => {
  const db = createLiveExecutor(getLiveEnv())
  const database = createPrefix('view_bytes')
  const queries = {
    binary_v: "SELECT '\\xFF' AS val",
    unicode_v: "SELECT '�' AS val",
    binary_mv: `SELECT '\\xFE' AS val FROM ${database}.src`,
  }
  try {
    await db.command(`CREATE DATABASE ${database}`)
    for (const name of ['src', 'dest']) {
      await db.command(`CREATE TABLE ${database}.${name} (val String) ENGINE = MergeTree ORDER BY val`)
      await waitForTable(db, database, name)
    }
    await db.command(`CREATE VIEW ${database}.binary_v AS ${queries.binary_v}`)
    await db.command(`CREATE VIEW ${database}.unicode_v AS ${queries.unicode_v}`)
    await db.command(`CREATE MATERIALIZED VIEW ${database}.binary_mv TO ${database}.dest AS ${queries.binary_mv}`)
    for (const name of Object.keys(queries)) await waitForView(db, database, name)

    const ddl = await listNonTableRows(db, [database])
    const views = await listViewDetails(db, [database])
    const formatted = await canonicalizeSqlFragments(db, views.map((view) => view.query), { wrap: false })
    for (const [name, query] of Object.entries(queries)) {
      expect(ddl.find((row) => row.name === name)?.create_table_query).toContain(`AS ${query}`)
      expect(views.find((view) => view.name === name)?.query).toBe(query)
      expect(formatted.get(query)).toBe(query)
    }
    expect(views.find((view) => view.name === 'binary_mv')?.to).toEqual({ database, name: 'dest' })
  } finally {
    await dropDatabase(db, database)
    await db.close()
  }
}, 60_000)

test('implicit primary and sampling keys match ORDER BY even alongside an unreadable table', async () => {
  const db = createLiveExecutor(getLiveEnv())
  const database = createPrefix('key_bytes')
  const sample = "cityHash64(s, '\\xFF')"
  try {
    await db.command(`CREATE DATABASE ${database}`)
    await db.command(`CREATE TABLE ${database}.events (id UInt32, s String)
      ENGINE = MergeTree ORDER BY (id, ${sample}) SAMPLE BY ${sample}`)
    await db.command(`CREATE TABLE ${database}.extra (\`c\\xFF\` String) ENGINE = MergeTree ORDER BY tuple()`)
    await waitForTable(db, database, 'events')
    await waitForTable(db, database, 'extra')

    const managed = new Set([`${database}.events`])
    expect(await db.listTableDetails([database], managed)).toMatchObject([{
      primaryKey: `id, ${sample}`, orderBy: `(id, ${sample})`, sampleBy: sample,
    }])
    await expect(db.listTableDetails([database])).rejects.toThrow(`${database}.extra: invalid UTF-8`)
  } finally {
    await dropDatabase(db, database)
    await db.close()
  }
}, 60_000)

test('scalar formatting normalizes operators, aliases and CASE without losing literal bytes', async () => {
  const db = createLiveExecutor(getLiveEnv())
  try {
    const pairs = [
      ["s == '\\xff'", "s = '\\xFF'"],
      ["LOWER(s) = '\\xFF'", "lower(s) = '\\xFF'"],
      ["LCASE(s) = '\\xff'", "lower(s) = '\\xFF'"],
      ["CASE WHEN s = '\\xFF' THEN 1 ELSE 2 END", "multiIf(s = '\\xFF', 1, 2)"],
    ] as const
    const controls = ["s = '\\xFE'", "s = '�'"]
    const formatted = await canonicalizeSqlFragments(db, [...pairs.flat(), ...controls], { wrap: true })
    for (const [written, stored] of pairs) {
      expect(formatted.get(written)).toBe(stored)
      expect(formatted.get(stored)).toBe(stored)
    }
    for (const query of controls) expect(formatted.get(query)).toBe(query)
    const invalid = "SELECT 1 AS `c\\xFF`"
    const warnings: string[] = []
    const queries = await canonicalizeSqlFragments(db, [invalid, 'SELECT LCASE(s)'], {
      wrap: false, onInvalidSQL: (error) => warnings.push(error.message),
    })
    expect(warnings).toHaveLength(1)
    expect([...queries.values()]).toEqual(['SELECT lower(s)'])
    await expect(canonicalizeSqlFragments(db, ['`c\\xFF`'], { wrap: true })).rejects.toThrow('invalid UTF-8')
  } finally {
    await db.close()
  }
}, 60_000)

test('column types, defaults and skipping indexes preserve the same byte as CREATE TABLE', async () => {
  const db = createLiveExecutor(getLiveEnv())
  const database = createPrefix('column_bytes')
  try {
    await db.command(`CREATE DATABASE ${database}`)
    await db.command(`CREATE TABLE ${database}.events (
      id UInt64, s String DEFAULT '\\xFF', e Enum8('\\xFF' = 1, 'ok' = 2) DEFAULT 1,
      INDEX sk s = '\\xFF' TYPE minmax GRANULARITY 1) ENGINE = MergeTree ORDER BY id`)
    await waitForTable(db, database, 'events')
    const [table] = await db.listTableDetails([database])
    expect(table?.columns[1]?.default).toBe("'\\xFF'")
    expect(table?.columns[2]?.type).toBe("Enum8('\\xFF' = 1, 'ok' = 2)")
    expect(table?.indexes[0]?.expression).toBe("s = '\\xFF'")
  } finally {
    await dropDatabase(db, database)
    await db.close()
  }
}, 60_000)

test('dictionary defaults replay binary bytes separately from literal backslashes', async () => {
  const db = createLiveExecutor(getLiveEnv())
  const database = createPrefix('dictionary_bytes')
  const literals = ["'\\xFF'", "'\\xFE'", "'\\\\xFF'", "'\\n'", "'\\\\n'", "'\\t'", "'\\\\'", "'\\0'", "'�'", "'\\''", "'  '", "'café'"]
  const attributes = literals.map((value, i) => `v${i} String DEFAULT ${value}`)
  try {
    await db.command(`CREATE DATABASE ${database}`)
    await db.command(`CREATE DICTIONARY ${database}.d (id UInt64, ${attributes.join(', ')})
      PRIMARY KEY id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)
      SETTINGS(format_csv_null_representation = '\\\\N', format_custom_field_delimiter = '\\xFF')`)
    await waitForDictionary(db, database, 'd')
    const [dictionary] = await listDictionaryDetails(db, [database])
    const [row] = await listNonTableRows(db, [database])
    expect(dictionary?.createQuery).toBe(row?.create_table_query)
    expect(parseDictionarySettingsFromCreateDictionaryQuery(row?.create_table_query)).toEqual({
      format_csv_null_representation: '\\\\N', format_custom_field_delimiter: '\\xFF',
    })
    const parsed = parseDictionaryAttributesFromCreateDictionaryQuery(row?.create_table_query)
    const defaults = parsed.slice(1).map((attribute) => renderDefault(attribute.default ?? ''))
    expect(await db.query(`SELECT arrayMap(x -> hex(x), [${defaults.join(', ')}]) AS bytes`)).toEqual([{
      bytes: ['FF', 'FE', '5C784646', '0A', '5C6E', '09', '5C', '00', 'EFBFBD', '27', '2020', '636166C3A9'],
    }])
  } finally {
    await dropDatabase(db, database)
    await db.close()
  }
}, 60_000)

test('EXPLAIN SYNTAX preserves bytes when ClickHouse repeats a CTE across UNION branches', async () => {
  const db = createLiveExecutor(getLiveEnv())
  try {
    const pairs = ["'\\xFF'", "'\\xFE'", "'�'"].map((literal) => {
      const cte = `WITH c AS (SELECT number AS id, ${literal} AS s FROM numbers(3))`
      const first = `${cte} SELECT id, s FROM c WHERE id IN (SELECT number FROM numbers(2)) UNION ALL`
      return [`${first} SELECT id, s FROM c`, `${first} ${cte} SELECT id, s FROM c`] as const
    })
    const result = await canonicalizeSqlFragments(db, pairs.flat(), { wrap: false, storedQueryPairs: pairs })
    expect(result.size).toBe(6)
    for (const [expected, actual] of pairs) expect(result.get(expected)).toBe(result.get(actual))
    expect(new Set(result.values()).size).toBe(3)
  } finally {
    await db.close()
  }
}, 60_000)

test('EXPLAIN placeholders cannot hide changes inside scalar subqueries', async () => {
  const db = createLiveExecutor(getLiveEnv())
  try {
    const select = (fn: string) =>
      `WITH c AS (SELECT number AS id FROM numbers(3)) SELECT id FROM c WHERE id > (SELECT ${fn}(number) FROM numbers(2))`
    const aliased = (fn: string) =>
      `WITH c AS (SELECT number AS id FROM numbers(3)) SELECT id, (SELECT ${fn}(number) FROM numbers(2)) AS m FROM c`
    const pairs = [select, aliased].map((query) => [query('max'), query('min')] as const)
    const result = await canonicalizeSqlFragments(db, pairs.flat(), { wrap: false, storedQueryPairs: pairs })
    expect(new Set(result.values()).size).toBe(4)
  } finally {
    await db.close()
  }
}, 60_000)

test('EXPLAIN preserves shared scalar aliases across EXCEPT and INTERSECT', async () => {
  const db = createLiveExecutor(getLiveEnv())
  try {
    const pairs = ['max', 'min'].flatMap((fn) => {
      const prefix = `WITH (SELECT ${fn}(number) FROM numbers(4)) AS \`dotted.m\` `
      const first = `${prefix}SELECT * FROM numbers(4) WHERE number < \`dotted.m\` AND number IN (SELECT number FROM numbers(2)) EXCEPT ALL `
      const second = 'SELECT number FROM numbers(4) WHERE number = `dotted.m`'
      const projection = 'SELECT `dotted.m` AS x'
      const intersect = `${prefix}${projection} INTERSECT ALL `
      return [
        [first + second, first + prefix + second] as const,
        [intersect + projection, intersect + prefix + projection] as const,
      ]
    })
    const result = await canonicalizeSqlFragments(db, pairs.flat(), { wrap: false, storedQueryPairs: pairs })
    expect(result.size).toBe(8)
    for (const [expected, actual] of pairs) expect(result.get(expected)).toBe(result.get(actual))
    expect(new Set(result.values()).size).toBe(4)
  } finally {
    await db.close()
  }
}, 60_000)
