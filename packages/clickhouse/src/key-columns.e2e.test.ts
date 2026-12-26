import { expect, onTestFinished, test } from 'bun:test'
import { createStatelessLiveExecutor, createPrefix, dropDatabase, LOCAL_STACK_ENV, waitForTable } from './e2e-testkit.js'

// Always on the local stack: ObsessionDB stores these keys without quotes, which
// changes what they mean when a server loads the table again.
test('MergeTree keys keep columns distinct from constants through readback and replay', async () => {
  const db = createStatelessLiveExecutor(LOCAL_STACK_ENV)
  const database = createPrefix('key_columns')
  onTestFinished(async () => {
    await dropDatabase(db, database)
    await db.close()
  })
  const key = (word: string) => `cityHash64(id, ${word})`
  const create = async (name: string, column: string, partition: string, primary: string, order: string, sample: string) => {
    await db.command(`CREATE TABLE ${database}.${name} (id UInt64, \`${column}\` UInt8)
      ENGINE=MergeTree PARTITION BY ${partition} PRIMARY KEY ${primary} ORDER BY ${order} SAMPLE BY ${sample}`)
    await waitForTable(db, database, name)
  }
  await db.command(`CREATE DATABASE ${database}`)
  for (const word of ['true', 'false', 'inf', 'infinity', 'nan']) {
    const expression = key(`\`${word}\``)
    await create(`col_${word}`, word, expression, expression, `(${expression}, id)`, expression)
  }
  const tables = await db.listTableDetails([database])
  expect(tables).toHaveLength(5)
  for (const table of tables) {
    const word = table.name.slice(4)
    const expression = key(`\`${word}\``)
    expect(table).toMatchObject({
      partitionBy: expression, primaryKey: expression, orderBy: `(${expression}, id)`, sampleBy: expression,
    })
    const name = `replay_${word}`
    await create(name, word, String(table.partitionBy), String(table.primaryKey), String(table.orderBy), String(table.sampleBy))
    await db.command(`INSERT INTO ${database}.${name} VALUES (7,17),(7,18),(7,19)`)
    expect(await db.query(`SELECT toUInt32(uniqExact(_partition_id)) AS partitions FROM ${database}.${name}`))
      .toEqual([{ partitions: 3 }])
  }
}, 60_000)
