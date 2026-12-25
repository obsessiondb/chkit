import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJournalTableName, createLiveExecutor, createPrefix, dropDatabase, getLiveEnv } from './e2e-testkit.js'
import { core, nodeCli, root } from './node-cli-fixture.js'

async function selectFixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'chkit-select-'))
  const database = `${createPrefix('ctas')}db`
  const env = getLiveEnv()
  const executor = createLiveExecutor(env)
  const config = join(cwd, 'clickhouse.config.ts')
  const schema = join(cwd, 'schema.ts')
  const connection = {
    url: env.clickhouseUrl, database: env.clickhouseDatabase,
    username: env.clickhouseUser, password: env.clickhousePassword,
  }
  const configure = (live: boolean, cluster?: string) => writeFile(config, `
    import { codegen } from '${root}/packages/plugin-codegen/src/index.ts'
    export default {
      schema: '${schema}',
      clickhouse: ${live ? JSON.stringify({ ...connection, cluster }) : 'undefined'},
      plugins: [codegen({ outFile: './types.ts' })],
    }
  `)
  const header = `
    import { table, sql } from '${core}'
    const fields = { database: '${database}', engine: 'MergeTree', orderBy: ['id'] }
    const columns = [{ name: 'id', type: 'UInt64' }]
  `
  const write = (infer: boolean, query: string, name = 'a_copy', renamedFrom?: string) => writeFile(schema, `${header}
    export const source = table({ ...fields, name: 'z_source', columns, as: sql\`SELECT number AS id FROM numbers(3)\` })
    export const copy = table({ ...fields, name: '${name}', renamedFrom: ${renamedFrom ? JSON.stringify({ name: renamedFrom }) : 'undefined'}, columns: ${infer ? "'infer'" : 'columns'}, as: ${JSON.stringify(query)} })
  `)
  const journal = createJournalTableName('ctas')
  const { run, ok } = nodeCli(cwd, config, journal)
  const original = `SELECT id FROM ${database}.z_source WHERE id < 2`
  const edited = `SELECT id FROM ${database}.z_source WHERE id > 0`
  const ids = (name: string) => executor.query(`SELECT toUInt32(id) AS value FROM ${name} ORDER BY id`)
  const rows = () => ids(`${database}.a_copy`)
  const close = async () => {
    await dropDatabase(executor, database)
    await executor.close()
    await rm(cwd, { recursive: true, force: true })
  }
  return { connection, cwd, config, schema, database, executor, journal, configure, write, header, run, ok, rows, original, edited, ids, close }
}

export function withSelect(body: (fixture: Awaited<ReturnType<typeof selectFixture>>) => Promise<void>) {
  return async () => {
    const fixture = await selectFixture()
    try {
      await body(fixture)
    } finally {
      await fixture.close()
    }
  }
}
