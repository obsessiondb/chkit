import { expect, test } from 'bun:test'

import { canonicalizeSqlFragments } from './canonicalize.js'
import { createLiveExecutor, createPrefix, dropDatabase, getLiveEnv, waitForTable, waitForView } from './e2e-testkit.js'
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
