import { expect, test } from 'bun:test'

import { createLiveExecutor, createPrefix, dropDatabase, getLiveEnv, waitForTable } from './e2e-testkit.js'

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
