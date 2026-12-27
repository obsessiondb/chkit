import { rm, writeFile } from 'node:fs/promises'
import { expect, test } from 'bun:test'
import { createFixture } from './drift-fixture.js'
import {
  createJournalTableName, createLiveExecutor, createPrefix,
  getLiveEnv, quoteIdent, waitForRows, waitForTable, waitForTableAbsent,
} from './e2e-testkit.js'
import { core, builtCli } from './built-cli-fixture.js'

const history = {
  1: 'sampleBy: sql`cityHash64( "id" )`',
  2: "sampleBy: 'id'",
  3: '',
  4: "sampleBy: 'id'",
}

async function samplingFixture() {
  const env = getLiveEnv()
  const executor = createLiveExecutor(env)
  const database = env.clickhouseDatabase
  const name = `${createPrefix('sampling')}events`
  const journal = createJournalTableName('sampling')
  const target = `${quoteIdent(database)}.${quoteIdent(name)}`
  const { dir, configPath, schemaPath } = await createFixture({ database, usersTableName: name })
  const { run, ok: cli } = builtCli(dir, configPath, journal, 'node')
  const writeSchema = (sample: string) => writeFile(schemaPath, `
    import { schema, table, sql } from '${core}'
    export default schema(table({
      database: '${database}', name: '${name}', engine: 'MergeTree',
      columns: [{ name: 'id', type: 'UInt64' }],
      orderBy: ['id', 'cityHash64(id)'], ${sample}
    }))
  `)
  const waitForKey = (key: string) => waitForRows<{ sampling_key: string }>(executor,
    `SELECT sampling_key FROM system.tables WHERE database = '${database}' AND name = '${name}'`,
    rows => rows[0]?.sampling_key === key, 'sampling key'
  )
  const drift = () => cli('drift', '--table', `${database}.${name}`).tableDrift
  const sampleCount = async () => Number((await executor.query<{ n: string }>(
    `SELECT count() AS n FROM ${target} SAMPLE 0.5`
  ))[0]?.n)
  const generate = async (step: number, sample: string) => {
    await writeSchema(sample)
    cli('generate', '--migration-id', `2099010100000${step}`)
  }
  const migrate = async (step: keyof typeof history) => {
    await generate(step, history[step])
    expect(cli('migrate', '--execute').schemaWarnings).toBeUndefined()
  }
  const close = async () => {
    await executor.command(`DROP TABLE IF EXISTS ${target}`)
    await executor.command(`DROP TABLE IF EXISTS ${quoteIdent(database)}.${quoteIdent(journal)}`)
    await executor.close()
    await rm(dir, { recursive: true, force: true })
  }
  return { database, name, journal, executor, target, run, cli, writeSchema, generate, migrate, waitForKey, drift, sampleCount, close }
}

test('Node CLI preserves sampling through creation, drift, removal and adoption', async () => {
  const { database, name, executor, target, run, cli, writeSchema, migrate, waitForKey, drift, sampleCount, close } = await samplingFixture()
  try {
    await writeSchema("sampleBy: 'intHash32(id)'")
    const invalid = run('generate')
    expect(invalid.exitCode).toBe(1)
    expect(invalid.stdout + invalid.stderr).toContain('sampleBy')
    await migrate(1)
    await waitForTable(executor, database, name)
    await waitForKey('cityHash64(id)')
    expect(drift()).toEqual([])
    expect(cli('generate').operationCount).toBe(0)
    await executor.command(`INSERT INTO ${target} SELECT number FROM numbers(64)`)
    expect(await sampleCount()).toBe(34)

    await migrate(2)
    await waitForKey('id')
    expect(await sampleCount()).toBe(64)
    await migrate(3)
    await waitForKey('')
    expect(drift()).toEqual([])

    await executor.command(`ALTER TABLE ${target} MODIFY SAMPLE BY id`)
    await waitForKey('id')
    const mismatch = [{ sampleByMismatch: true, reasonCodes: ['sample_by_mismatch'] }]
    expect(drift()).toMatchObject(mismatch)
    const check = run('check', '--table', `${database}.${name}`)
    expect(check.exitCode).toBe(1)
    expect(JSON.parse(check.stdout).drifted).toBe(true)
    expect(cli('generate').operationCount).toBe(0)
    await migrate(4)
    expect(drift()).toEqual([])
    await executor.command(`ALTER TABLE ${target} MODIFY SAMPLE BY cityHash64(id)`)
    await waitForKey('cityHash64(id)')
    expect(drift()).toMatchObject(mismatch)
    await executor.command(`ALTER TABLE ${target} REMOVE SAMPLE BY`)
    await waitForKey('')
    expect(drift()).toMatchObject(mismatch)
  } finally {
    await close()
  }
}, 180_000)

test('Node CLI replays the full sampling history on a clean target', async () => {
  const { database, name, journal, executor, cli, generate, waitForKey, drift, close } = await samplingFixture()
  try {
    for (const [step, sample] of Object.entries(history)) await generate(Number(step), sample)
    await waitForTableAbsent(executor, database, name)
    await waitForTableAbsent(executor, database, journal)
    cli('migrate', '--execute')
    await waitForKey('id')
    expect(drift()).toEqual([])
    expect(cli('generate').operationCount).toBe(0)
  } finally {
    await close()
  }
}, 180_000)
