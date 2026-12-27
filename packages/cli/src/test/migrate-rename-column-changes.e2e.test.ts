import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CORE_ENTRY,
  createJournalTableName,
  createLiveExecutor,
  createPrefix,
  formatTestDiagnostic,
  getLiveEnv,
  pollUntil,
  quoteIdent,
  runCli,
  runCliWithRetry,
} from './e2e-testkit.js'

interface Change {
  label: string
  before: string
  after: string
  beforeTable?: string
  afterTable?: string
  /** Rows written before the change and after it, as `(id, …) VALUES …`. */
  insert: string
  insertAfter: string
  select: string
  rows: string[]
  types: Record<string, string>
  renameTable?: boolean
}

const index = (name: string) => `{ name: 'i', expression: '${name}', type: 'minmax', granularity: 1 }`
const text = { insert: "(id, s) VALUES (1, '42'), (2, '7')", insertAfter: '(id) VALUES (3)' }

const changes: Change[] = [
  {
    label: 'type', ...text,
    before: "{ name: 's', type: 'String' }",
    after: "{ name: 's2', renamedFrom: 's', type: 'LowCardinality(String)' }",
    select: 's2', rows: ['42', '7', ''], types: { s2: 'LowCardinality(String)' },
  },
  {
    label: 'type, nullable, default, codec and comment', ...text,
    before: "{ name: 's', type: 'String' }",
    after: "{ name: 's2', renamedFrom: 's', type: 'UInt32', nullable: true, default: 5, codec: { kind: 'ZSTD', level: 3 }, comment: 'count' }",
    select: 'toString(s2)', rows: ['42', '7', '5'], types: { s2: 'Nullable(UInt32)' },
  },
  {
    label: 'removed default, codec and comment', ...text,
    before: "{ name: 's', type: 'String', default: 'abc', codec: { kind: 'ZSTD', level: 3 }, comment: 'count' }",
    after: "{ name: 's2', renamedFrom: 's', type: 'UInt32' }",
    select: 'toString(s2)', rows: ['42', '7', '0'], types: { s2: 'UInt32' },
  },
  {
    label: 'DEFAULT to MATERIALIZED', ...text,
    before: "{ name: 's', type: 'String', default: 'abc' }",
    after: "{ name: 's2', renamedFrom: 's', type: 'String', defaultKind: 'MATERIALIZED', default: { expression: 'toString(id)' } }",
    select: 's2', rows: ['42', '7', '3'], types: { s2: 'String' },
  },
  {
    label: 'type with a dependent default that only takes the other type', ...text,
    before: "{ name: 's', type: 'String' }, { name: 'b', type: 'UInt64', default: { expression: 'length(s)' } }",
    after: "{ name: 's2', renamedFrom: 's', type: 'UInt64' }, { name: 'b', type: 'UInt64', default: { expression: 's2 + 1' } }",
    select: "concat(toString(s2), ',', toString(b))", rows: ['42,2', '7,1', '0,1'], types: { s2: 'UInt64', b: 'UInt64' },
  },
  {
    label: 'type with a dependent default that takes both', ...text,
    before: "{ name: 's', type: 'String' }, { name: 'b', type: 'String', default: { expression: 'toString(s)' } }",
    after: "{ name: 's2', renamedFrom: 's', type: 'UInt64' }, { name: 'b', type: 'String', default: { expression: 'toString(s2)' } }",
    select: "concat(toString(s2), ',', b)", rows: ['42,42', '7,7', '0,0'], types: { s2: 'UInt64', b: 'String' },
  },
  {
    label: 'type with a dropped and an added reader', ...text,
    before: "{ name: 's', type: 'String' }, { name: 'b', type: 'UInt64', default: { expression: 'length(s)' } }",
    after: "{ name: 's2', renamedFrom: 's', type: 'UInt64' }, { name: 'c', type: 'UInt64', default: { expression: 's2 + 1' } }",
    select: "concat(toString(s2), ',', toString(c))", rows: ['42,43', '7,8', '0,1'], types: { s2: 'UInt64', c: 'UInt64' },
  },
  {
    label: 'type with an index, a constraint and a projection', ...text, insertAfter: "(id, s2) VALUES (3, 'z')",
    before: "{ name: 's', type: 'String' }",
    beforeTable: `indexes: [${index('s')}], constraints: [{ name: 'c', check: "s != 'x'" }], projections: [{ name: 'p', query: 'SELECT s, count() GROUP BY s' }]`,
    after: "{ name: 's2', renamedFrom: 's', type: 'LowCardinality(String)' }",
    afterTable: `indexes: [${index('s2')}], constraints: [{ name: 'c', check: "s2 != 'x'" }], projections: [{ name: 'p', query: 'SELECT s2, count() GROUP BY s2' }]`,
    select: 's2', rows: ['42', '7', 'z'], types: { s2: 'LowCardinality(String)' },
  },
  {
    label: 'type with a TTL',
    insert: "(id, s) VALUES (1, '2099-01-02 03:04:05')", insertAfter: "(id, s2) VALUES (2, '2099-01-03')",
    before: "{ name: 's', type: 'DateTime' }", beforeTable: "ttl: 's + INTERVAL 1 DAY'",
    after: "{ name: 's2', renamedFrom: 's', type: 'Date' }", afterTable: "ttl: 's2 + INTERVAL 1 DAY'",
    select: 'toString(s2)', rows: ['2099-01-02', '2099-01-03'], types: { s2: 'Date' },
  },
  {
    label: 'two renames, of which one changes', insert: "(id, s, t) VALUES (1, '42', 'a')", insertAfter: '(id) VALUES (2)',
    before: "{ name: 's', type: 'String', default: { expression: 't' } }, { name: 't', type: 'String' }",
    after: "{ name: 's2', renamedFrom: 's', type: 'LowCardinality(String)', default: { expression: 't2' } }, { name: 't2', renamedFrom: 't', type: 'String' }",
    select: "concat(s2, ',', t2)", rows: ['42,a', ','], types: { s2: 'LowCardinality(String)', t2: 'String' },
  },
  {
    label: 'a table rename with a column rename and other changes', ...text, renameTable: true,
    before: "{ name: 's', type: 'String' }, { name: 'n', type: 'UInt8' }",
    after: "{ name: 's2', renamedFrom: 's', type: 'UInt64' }, { name: 'n', type: 'UInt16', default: 4 }, { name: 'x', type: 'String', default: 'x' }",
    afterTable: "comment: 'renamed'",
    select: "concat(toString(s2), ',', toString(n), ',', x)", rows: ['42,0,x', '7,0,x', '0,4,x'], types: { s2: 'UInt64', n: 'UInt16', x: 'String' },
  },
]

test.concurrent.each(changes)('one migration renames a column and changes: $label', async (change) => {
  const env = getLiveEnv()
  const executor = createLiveExecutor(env)
  const database = env.clickhouseDatabase
  const journal = createJournalTableName('renamechange')
  const before = `${createPrefix('renamechange')}t`
  const after = change.renameTable ? `${before}_new` : before
  const quoted = (name: string) => `${quoteIdent(database)}.${quoteIdent(name)}`
  const dir = await mkdtemp(join(tmpdir(), 'chkit-renamechange-e2e-'))
  const configPath = join(dir, 'clickhouse.config.ts')
  const writeSchema = (name: string, columns: string, extra = '') => writeFile(join(dir, 'schema.ts'),
    `import { schema, table } from '${CORE_ENTRY}'\nexport default schema(table({ database: '${database}', name: '${name}', engine: 'MergeTree()', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }, ${columns}], ${extra} }))\n`)
  const cli = async (command: string, ...args: string[]) => {
    const argv = [command, '--config', configPath, '--json', ...args]
    const cliEnv = { CHKIT_JOURNAL_TABLE: journal, CI: '1' }
    const result = command === 'migrate' ? await runCliWithRetry(dir, argv, { extraEnv: cliEnv }) : runCli(dir, argv, cliEnv)
    if (result.exitCode !== 0) throw new Error(formatTestDiagnostic(`${command} failed`, result))
    return JSON.parse(result.stdout)
  }
  try {
    await writeFile(configPath, `export default { schema: '${join(dir, 'schema.ts')}', outDir: '${join(dir, 'chkit')}', clickhouse: { url: '${env.clickhouseUrl}', username: '${env.clickhouseUser}', password: '${env.clickhousePassword}', database: '${database}' } }\n`)
    await writeSchema(before, change.before, change.beforeTable)
    await cli('generate', '--migration-id', '20990101000000')
    await cli('migrate', '--execute')
    await executor.command(`INSERT INTO ${quoted(before)} ${change.insert}`)

    await writeSchema(after, change.after, `${change.renameTable ? `renamedFrom: { name: '${before}' },` : ''} ${change.afterTable ?? ''}`)
    await cli('generate', '--migration-id', '20990101000001')
    await cli('migrate', '--execute', '--allow-destructive')
    await executor.command(`INSERT INTO ${quoted(after)} ${change.insertAfter}`)

    const rows = await pollUntil(
      () => executor.query<{ value: string }>(`SELECT ${change.select} AS value FROM ${quoted(after)} ORDER BY id`),
      (found) => found.length === change.rows.length
    )
    expect(rows.map(({ value }) => value)).toEqual(change.rows)
    const columns = await executor.query<{ name: string; type: string }>(`SELECT name, type FROM system.columns WHERE database = '${database}' AND table = '${after}' AND name != 'id'`)
    expect(Object.fromEntries(columns.map(({ name, type }) => [name, type]))).toEqual(change.types)
    expect((await cli('drift', '--table', `${database}.${after}`)).drifted).toBe(false)
    expect((await cli('generate', '--dryrun')).operations).toEqual([])
  } finally {
    for (const name of [before, after, journal]) await executor.command(`DROP TABLE IF EXISTS ${quoted(name)}`)
    await executor.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)
