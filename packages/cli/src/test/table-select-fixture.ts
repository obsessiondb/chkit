import { expect } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJournalTableName, createLiveExecutor, createPrefix, dropDatabase, getLiveEnv, quoteIdent, waitForTable } from './e2e-testkit.js'
import { core, builtCli, root } from './built-cli-fixture.js'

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
    import { database, table, sql } from '${core}'
    const fields = { database: '${database}', engine: 'MergeTree', orderBy: ['id'] }
    const columns = [{ name: 'id', type: 'UInt64' }]
  `
  // Explicit databases avoid repeated CREATE DATABASE requests. Lifecycle and replay cover implicit creation.
  const headerWithDatabase = `${header}export const db = database({ name: fields.database })\n`
  const writer = (prefix: string) => (infer: boolean, query: string, name = 'a_copy', renamedFrom?: string) => writeFile(schema, `${prefix}
    export const source = table({ ...fields, name: 'z_source', columns, as: sql\`SELECT number AS id FROM numbers(3)\` })
    export const copy = table({ ...fields, name: '${name}', renamedFrom: ${renamedFrom ? JSON.stringify({ name: renamedFrom }) : 'undefined'}, columns: ${infer ? "'infer'" : 'columns'}, as: ${JSON.stringify(query)} })
  `)
  const journal = createJournalTableName('ctas')
  const { run, ok } = builtCli(cwd, config, journal)
  const loadExpressions = async (
    expressions: readonly (readonly [string, string, readonly number[]])[],
    partitioned: Record<string, string> = {},
  ) => {
    await configure(true)
    const tables = [
      ...expressions.map(([name, as]) => ({ name: `expr_${name}`, as })),
      ...Object.entries(partitioned).map(([name, query]) => ({
        name: `expr_keys_${name}`, partitionBy: 'id', as: `${query} SETTINGS max_partitions_per_insert_block=188`,
      })),
    ]
    await writeFile(schema, `${header}
      export const examples = ${JSON.stringify(tables)}.map(def => table({ ...fields, columns: 'infer', ...def }))
    `)
    ok('generate', '--table', 'expr_*')
    ok('migrate', '--apply')
    for (const [name, , expected] of expressions) {
      await waitForTable(executor, database, `expr_${name}`)
      expect(await ids(`${database}.expr_${name}`), name).toEqual(expected.map((value) => ({ value })))
    }
  }
  const original = `SELECT id FROM ${database}.z_source WHERE id < 2`
  const edited = `SELECT id FROM ${database}.z_source WHERE id > 0`
  const ids = (name: string) => executor.query(`SELECT toUInt32(id) AS value FROM ${name} ORDER BY id`)
  const rows = () => ids(`${database}.a_copy`)
  const close = async () => {
    await dropDatabase(executor, database)
    await executor.command(`DROP TABLE IF EXISTS ${quoteIdent(connection.database)}.${quoteIdent(journal)}`)
    await executor.close()
    await rm(cwd, { recursive: true, force: true })
  }
  return {
    connection, cwd, config, schema, database, executor, journal, configure, run, ok, close,
    headerWithDatabase, write: writer(header), writeWithDatabase: writer(headerWithDatabase),
    loadExpressions, rows, original, edited, ids,
  }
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
