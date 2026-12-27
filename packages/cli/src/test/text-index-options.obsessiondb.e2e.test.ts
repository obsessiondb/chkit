import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planDiff, table, toCreateSQL, type TableDefinition, type TextSkipIndex } from '@chkit/core'
import { waitForDDLPropagation } from '@chkit/clickhouse'
import { renderSchemaFile } from '../../../plugin-pull/src/render-schema.js'
import { compareTableShape } from '../commands/drift/compare.js'
import { CORE_ENTRY, createLiveExecutor, createPrefix, getLiveEnv, waitForTable } from './e2e-testkit.js'

const env = getLiveEnv()
const docs = (name: string, index: TextSkipIndex): TableDefinition =>
  table({
    database: env.clickhouseDatabase,
    name,
    engine: 'MergeTree()',
    columns: [
      { name: 'id', type: 'UInt64' },
      { name: 'body', type: 'String' },
    ],
    primaryKey: ['id'],
    orderBy: ['id'],
    indexes: [index],
  })

async function loadPulled(definition: TableDefinition, dir: string): Promise<TableDefinition> {
  const path = join(dir, `${definition.name}.ts`)
  await writeFile(
    path,
    renderSchemaFile([definition]).replace("'@chkit/core'", JSON.stringify(CORE_ENTRY)),
  )
  return (await import(path)).default[0]
}

test('text index tuning, newer options, and materializing existing rows', async () => {
  const executor = createLiveExecutor(env)
  const name = `${createPrefix('text_options')}docs`
  const [{ version }] = await executor.query<{ version: string }>('SELECT version() AS version')
  const [major, minor] = version.split('.').map(Number)
  const newerOptions = major > 26 || (major === 26 && minor >= 8)
  const index: TextSkipIndex = {
    name: 'idx',
    expression: 'body',
    type: 'text',
    tokenizer: 'splitByNonAlpha',
    dictionaryBlockSize: 512,
    dictionaryBlockFrontcodingCompression: false,
    postingListBlockSize: 1024,
    postingListCodec: 'bitpacking',
    ...(newerOptions ? { postprocessor: 'lower(body)', supportPhraseSearch: true } : {}),
  }
  const definition = {
    ...docs(name, index),
    ...(newerOptions ? { settings: { allow_experimental_text_index_phrase_search: 1 } } : {}),
  }
  const fullName = `${definition.database}.${name}`
  const dir = await mkdtemp(join(tmpdir(), 'chkit-text-options-'))
  try {
    await executor.command(toCreateSQL({ ...definition, indexes: [] }))
    await waitForTable(executor, definition.database, name)
    await executor.command(
      `INSERT INTO ${fullName} VALUES (1, 'hello world'), (2, 'goodbye world')`,
    )
    for (const op of planDiff([{ ...definition, indexes: [] }], [definition]).operations) {
      await executor.command(op.sql)
      await waitForDDLPropagation(executor, op.type, op.key, { statement: op.sql })
    }
    await executor.command(
      `ALTER TABLE ${fullName} MATERIALIZE INDEX idx SETTINGS mutations_sync = 2`,
    )
    const actual = (await executor.listTableDetails([definition.database])).find(
      (item) => item.name === name,
    )
    if (!actual) throw new Error('Missing test table')
    expect(compareTableShape(definition, actual)).toBeNull()
    const pulled = await loadPulled({ ...definition, indexes: actual.indexes }, dir)
    expect(planDiff([definition], [pulled]).operations).toEqual([])
    const fn = newerOptions ? "hasPhrase(body, 'hello world')" : "hasAllTokens(body, ['hello'])"
    expect(
      (await executor.query<{ id: number }>(`SELECT id FROM ${fullName} WHERE ${fn} SETTINGS select_sequential_consistency = 1`)).map((row) =>
        Number(row.id),
      ),
    ).toEqual([1])
  } finally {
    await executor.command(`DROP TABLE IF EXISTS ${fullName} SYNC`)
    await executor.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 60000)
