import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'

import { CORE_ENTRY, createLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic, runCli } from './e2e-testkit.js'

const db = createLiveExecutor(LOCAL_STACK_ENV)
const TIMEOUT_MS = 120_000
let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'chkit-unmanaged-'))
})
afterAll(async () => {
  await db.close()
  await rm(dir, { recursive: true, force: true })
})

async function createProject(label: string) {
  const database = createPrefix(label)
  const configPath = join(dir, `${label}.config.ts`)
  const schemaPath = join(dir, `${label}.schema.ts`)
  await writeFile(configPath, `export default ${JSON.stringify({
    schema: schemaPath,
    outDir: join(dir, label),
    clickhouse: { url: LOCAL_STACK_ENV.clickhouseUrl, username: LOCAL_STACK_ENV.clickhouseUser, password: LOCAL_STACK_ENV.clickhousePassword, database },
  })}`)
  await db.command(`CREATE DATABASE ${database}`)
  const text = (command: string, args: string[] = [], exitCode = 0) => {
    const result = runCli(dir, [command, '--config', configPath, ...args], { CI: '1' })
    expect(result.exitCode, formatTestDiagnostic(command, result)).toBe(exitCode)
    return result.stdout
  }
  return {
    database,
    text,
    json: (command: string, args: string[] = [], exitCode = 0) => JSON.parse(text(command, [...args, '--json'], exitCode)),
    writeSchema: (body: string) =>
      writeFile(schemaPath, `import { materializedView, schema, table, view } from ${JSON.stringify(CORE_ENTRY)}\nconst database = '${database}'\n${body}`),
  }
}

test('clauses without a schema field are reported by drift, check and pull, and by migrate before a rebuild drops them', async () => {
  const { database, text, json, writeSchema } = await createProject('unmanaged')
  const events = `${database}.events`
  const writeEvents = (partitionBy: string, projection = 'SELECT id ORDER BY ts', mvQuery = 'SELECT id') => writeSchema(`
const events = table({
  database, name: 'events', engine: 'MergeTree()', orderBy: ['id'], partitionBy: '${partitionBy}',
  columns: [
    { name: 'id', type: 'UInt64' },
    { name: 'ttl', type: 'DateTime', comment: 'TTL ts' },
    { name: 'ts', type: 'DateTime', default: 'fn:ttl' },
    { name: 'kind', type: "Enum8('a' = 1, 'b, TTL' = 2)", default: 'a' },
    { name: 'day', type: 'Date', defaultKind: 'MATERIALIZED', default: 'fn:toDate(ts)' },
    { name: 'twice', type: 'UInt64', defaultKind: 'ALIAS', default: 'fn:id*2' },
    { name: 'raw', type: 'UInt8', defaultKind: 'EPHEMERAL' },
    { name: 'label', type: 'LowCardinality(Nullable(String))', codec: { kind: 'ZSTD', level: 3 }, comment: "it's, a (comment)" },
    { name: 'payload', type: 'String', default: { expression: "if(raw = 1, concat('SETTINGS (a = 1)', toString(id)), 'x')" } },
  ],
  indexes: [{ name: 'i', type: 'minmax', expression: 'ts', granularity: 1 }],
  projections: [{ name: 'p', query: '${projection}' }, { name: 'pi', index: 'ts', type: 'basic' }],
  constraints: [{ name: 'c', check: 'id >= 0' }],
  ttl: 'ts + INTERVAL 1 YEAR',
})
const recent = view({ database, name: 'recent', as: 'SELECT id, label FROM ${events}' })
const ids = table({ database, name: 'ids', engine: 'MergeTree()', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }] })
const mv = materializedView({ database, name: 'mv', to: { database, name: 'ids' }, as: '${mvQuery} FROM ${events}' })
export default schema(events, recent, ids, mv)`)
  try {
    await writeEvents('toYYYYMM(ts)')
    text('generate')
    text('migrate', ['--apply'])
    expect(json('drift')).toMatchObject({ drifted: false, unmanagedClauses: [] })
    expect(json('check')).toMatchObject({ ok: true, warnings: [] })
    expect(json('pull', ['--dryrun', '--database', database]).warnings).toEqual([])

    await db.command(`ALTER TABLE ${events} MODIFY COLUMN payload String TTL ts + INTERVAL 7 DAY`)
    await db.command(`ALTER TABLE ${events} MODIFY COLUMN payload MODIFY SETTING min_compress_block_size = 1024`)
    await db.command(`ALTER TABLE ${events} ADD STATISTICS id TYPE tdigest SETTINGS allow_experimental_statistics = 1`)
    await db.command(`ALTER TABLE ${database}.recent MODIFY SQL SECURITY NONE`)
    await db.command(`ALTER TABLE ${events} DROP PROJECTION p`)
    await db.command(`ALTER TABLE ${events} ADD PROJECTION p (SELECT id ORDER BY ts) WITH SETTINGS (index_granularity = 1024)`)

    await db.command(`ALTER TABLE ${events} DROP PROJECTION pi`)
    await db.command(`ALTER TABLE ${events} ADD PROJECTION pi INDEX ts TYPE basic WITH SETTINGS (index_granularity = 1024)`)
    await db.command(`ALTER TABLE ${database}.mv COMMENT COLUMN id 'c'`)

    const eventClauses = [
      { object: events, column: 'id', clause: 'STATISTICS', sql: 'STATISTICS(tdigest)' },
      { object: events, column: 'payload', clause: 'TTL', sql: 'TTL ts + toIntervalDay(7)' },
      { object: events, column: 'payload', clause: 'SETTINGS', sql: 'SETTINGS (min_compress_block_size = 1024)' },
      { object: events, projection: 'p', clause: 'WITH SETTINGS', sql: 'WITH SETTINGS (index_granularity = 1024)' },
      { object: events, projection: 'pi', clause: 'WITH SETTINGS', sql: 'WITH SETTINGS (index_granularity = 1024)' },
    ]
    const mvClause = { object: `${database}.mv`, column: 'id', clause: 'COMMENT', sql: "COMMENT 'c'" }
    const unmanagedClauses = [...eventClauses, mvClause]
    expect(json('drift')).toMatchObject({ drifted: false, unmanagedClauses })
    expect(text('drift')).toContain(`- ${events} column payload: TTL ts + toIntervalDay(7)`)
    expect(json('check', ['--strict'])).toMatchObject({ ok: true, failedChecks: [], warnings: [expect.stringContaining('6 live clause(s)')] })
    expect(json('pull', ['--dryrun', '--database', database]).warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`${events} column payload: TTL ts + toIntervalDay(7)`),
        expect.stringContaining(`SQL SECURITY NONE of "${database}.recent"`),
      ])
    )

    await writeEvents('toYYYYMM(ts)', 'SELECT id ORDER BY kind', 'SELECT id + 1 AS id')
    text('generate')
    const inPlace = json('migrate', ['--apply', '--allow-destructive']).schemaWarnings
    const { unmanagedClauses: remaining } = json('drift')
    const eventsRemaining = eventClauses.filter(({ projection }) => projection !== 'p')
    // ClickHouse keeps the comment since 26.10.
    const keepsComment = remaining.length > eventsRemaining.length
    expect(remaining).toEqual(keepsComment ? [...eventsRemaining, mvClause] : eventsRemaining)
    expect(inPlace).toHaveLength(keepsComment ? 1 : 2)
    expect(inPlace).toEqual(expect.arrayContaining([
      expect.objectContaining({ operation: 'DROP PROJECTION', lostClauses: [eventClauses[3]] }),
      ...(keepsComment ? [] : [expect.objectContaining({ operation: 'MODIFY QUERY', lostClauses: [mvClause] })]),
    ]))

    await writeEvents('toYYYYMMDD(ts)', 'SELECT id ORDER BY kind', 'SELECT id + 1 AS id')
    text('generate')
    const schemaWarnings = [{ statement: 1, operation: 'DROP TABLE', message: expect.stringContaining(events), lostClauses: eventsRemaining }]
    expect(json('migrate')).toMatchObject({ mode: 'plan', schemaWarnings })
    expect(text('migrate')).toContain(`${events} projection pi: WITH SETTINGS (index_granularity = 1024)`)
    expect(json('migrate', ['--apply'], 3)).toMatchObject({ schemaWarnings })
    expect(json('migrate', ['--apply', '--allow-destructive'])).toMatchObject({ mode: 'execute', schemaWarnings })
    expect(json('drift')).toMatchObject({ drifted: false, unmanagedClauses: keepsComment ? [mvClause] : [] })
  } finally {
    await dropDatabase(db, database)
  }
}, TIMEOUT_MS)

test('migrate warns about clauses lost through formatted ALTERs and a rename across migrations', async () => {
  const { database, text, json, writeSchema } = await createProject('manual_replace')
  const events = `${database}.events`
  try {
    await writeSchema(`export default schema(table({
  database, name: 'events', engine: 'MergeTree()', orderBy: ['id'],
  columns: [{ name: 'id', type: 'UInt64' }, { name: 'ts', type: 'DateTime' }, { name: 'x', type: 'String' }],
}))`)
    text('generate')
    text('migrate', ['--apply'])
    await db.command(`ALTER TABLE ${events} MODIFY COLUMN x String TTL ts + INTERVAL 7 DAY`)
    await db.command(`ALTER TABLE ${events} ADD PROJECTION p (SELECT id ORDER BY ts) WITH SETTINGS (index_granularity = 1024)`)

    await db.command(`ALTER TABLE ${events} ADD COLUMN n Nested(a UInt8, b String)`)
    await db.command(`ALTER TABLE ${events} MODIFY COLUMN n.a Array(UInt8) TTL ts + INTERVAL 1 DAY`)
    await db.command(`CREATE VIEW ${database}.aliased (a, b) AS SELECT id, ts FROM ${events}`)
    const { warnings } = json('pull', ['--dryrun', '--database', database])
    expect(warnings.filter((warning: string) => warning.includes('aliased'))).toEqual([])

    const [formatted] = await db.query<{ sql: string }>(
      `SELECT formatQuery('ALTER TABLE ${events} DROP PROJECTION p, ADD PROJECTION p (SELECT ts ORDER BY id)') AS sql`
    )
    expect(formatted?.sql).toContain('(DROP PROJECTION p)')
    const migrations = join(dir, 'manual_replace', 'migrations')
    await writeFile(join(migrations, '29990101000000_a.sql'), `${formatted?.sql};\nALTER TABLE ${events} ADD COLUMN x2 LowCardinality(String);`)
    await writeFile(join(migrations, '29990101000001_b.sql'), `ALTER TABLE ${events} DROP COLUMN x;\nALTER TABLE ${events} RENAME COLUMN x2 TO x;\nALTER TABLE ${events} DROP COLUMN n;\nALTER TABLE ${events} ADD COLUMN n Nested(a UInt16, b String);`)

    const { schemaWarnings } = json('migrate', ['--apply', '--allow-destructive'])
    expect(schemaWarnings.filter((warning: { lostClauses?: unknown }) => warning.lostClauses)).toMatchObject([
      { migration: '29990101000000_a.sql', statement: 1, operation: 'DROP PROJECTION', lostClauses: [{ projection: 'p', clause: 'WITH SETTINGS' }] },
      { migration: '29990101000001_b.sql', statement: 1, operation: 'DROP COLUMN', lostClauses: [{ column: 'x', clause: 'TTL' }] },
      { migration: '29990101000001_b.sql', statement: 3, operation: 'DROP COLUMN', lostClauses: [{ column: 'n.a', clause: 'TTL' }] },
    ])
    expect(json('drift').unmanagedClauses).toEqual([])
  } finally {
    await dropDatabase(db, database)
  }
}, TIMEOUT_MS)

test('migrate warns about clauses of a table that has a pending baseline and a pending rename', async () => {
  const { database, text, json, writeSchema } = await createProject('adopted')
  const writeTable = (name: string, orderBy: string) => writeSchema(`export default schema(table({
  database, name: '${name}', engine: 'MergeTree()', orderBy: ['id'],
  columns: [{ name: 'id', type: 'UInt64' }, { name: 'ts', type: 'DateTime' }],
  projections: [{ name: 'p', query: 'SELECT id ORDER BY ${orderBy}' }],
}))`)
  try {
    await db.command(
      `CREATE TABLE ${database}.t (id UInt64, ts DateTime, PROJECTION p (SELECT id ORDER BY ts) WITH SETTINGS (index_granularity = 1024)) ENGINE = MergeTree ORDER BY id`
    )
    await writeTable('t', 'ts')
    text('generate')
    await writeTable('u', 'id')
    text('generate', ['--rename-table', `${database}.t=${database}.u`])
    expect(json('migrate', ['--apply', '--allow-destructive']).schemaWarnings).toMatchObject([
      { operation: 'DROP PROJECTION', lostClauses: [{ object: `${database}.t`, projection: 'p', clause: 'WITH SETTINGS' }] },
    ])
    expect(json('drift')).toMatchObject({ drifted: false, unmanagedClauses: [] })
  } finally {
    await dropDatabase(db, database)
  }
}, TIMEOUT_MS)

test('migrate --retry warns about a table that the failed run already renamed', async () => {
  const { database, text, json, writeSchema } = await createProject('resumed')
  try {
    await writeSchema(`export default schema(table({
  database, name: 't', engine: 'MergeTree()', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }, { name: 'ts', type: 'DateTime' }],
}))`)
    text('generate')
    text('migrate', ['--apply'])
    await db.command(`ALTER TABLE ${database}.t ADD PROJECTION p (SELECT id ORDER BY ts) WITH SETTINGS (index_granularity = 1024)`)
    const migration = '29990101000000_rename.sql'
    const writeMigration = (second: string) =>
      writeFile(
        join(dir, 'resumed', 'migrations', migration),
        `RENAME TABLE ${database}.t TO ${database}.u;\n${second};\nALTER TABLE ${database}.u DROP PROJECTION p, ADD PROJECTION p (SELECT ts ORDER BY id);`
      )
    await writeMigration('SELECT throwIf(1)')
    json('migrate', ['--apply', '--allow-destructive'], 1)

    await writeMigration('SELECT 1')
    const lost = {
      migration, statement: 3, operation: 'DROP PROJECTION', lostClauses: [{ object: `${database}.u`, projection: 'p', clause: 'WITH SETTINGS' }],
    }
    for (const args of [[], ['--apply', '--allow-destructive']]) {
      const { schemaWarnings } = json('migrate', ['--retry', migration, ...args])
      expect(schemaWarnings.filter((warning: { lostClauses?: unknown }) => warning.lostClauses)).toMatchObject([lost])
    }
  } finally {
    await dropDatabase(db, database)
  }
}, TIMEOUT_MS)

test('a cutover warns before the swap, also in the run after a separate backfill', async () => {
  const { database, text, json, writeSchema } = await createProject('cutover_resumed')
  const writeTable = (orderBy: string) => writeSchema(`export default schema(table({
  database, name: 't', engine: 'MergeTree()', orderBy: ${orderBy}, columns: [{ name: 'id', type: 'UInt64' }, { name: 'x', type: 'String' }],
}))`)
  try {
    await writeTable("['id']")
    text('generate')
    text('migrate', ['--apply'])
    await db.command(`INSERT INTO ${database}.t VALUES (1, 'a')`)
    await db.command(`ALTER TABLE ${database}.t MODIFY COLUMN x MODIFY SETTING min_compress_block_size = 1024`)
    await writeTable("['id', 'x']")
    text('generate', ['--cutover', `${database}.t=id`, '--cutover-copy', 'backfill'])
    const lost = expect.objectContaining({ lostClauses: [{ object: `${database}.t`, column: 'x', clause: 'SETTINGS', sql: 'SETTINGS (min_compress_block_size = 1024)' }] })
    expect(json('migrate').schemaWarnings).toContainEqual(lost)
    json('migrate', ['--apply', '--allow-destructive'], 1)

    const [shadow] = await db.query<{ name: string }>(`SELECT name FROM system.tables WHERE database = '${database}' AND name != 't' AND name NOT LIKE '\\_chkit%'`)
    await db.command(`INSERT INTO ${database}.${shadow?.name} SELECT * FROM ${database}.t`)
    expect(json('migrate').schemaWarnings).toContainEqual(lost)
    expect(json('migrate', ['--apply', '--allow-destructive']).schemaWarnings).toContainEqual(lost)
  } finally {
    await dropDatabase(db, database)
  }
}, TIMEOUT_MS)

test('a live refresh schedule drifts only when it differs from the declared one', async () => {
  const { database, text, json, writeSchema } = await createProject('refresh_drift')
  const refreshes = [
    { every: '90 MINUTE' },
    { every: '7 day' },
    { every: '1 YEAR 2 MONTH' },
    { every: '1 DAY', offset: '150 MINUTE', randomize: '3600 SECOND', append: true },
    { after: '60 SECOND', empty: true },
    { every: '1 HOUR', settings: { refresh_retries: 3, refresh_retry_initial_backoff_ms: '200' } },
    { every: '1 DAY', dependsOn: [{ database, name: 'mv1' }, { database, name: 'mv0' }] },
  ]
  try {
    await writeSchema(`
const columns = [{ name: 'n', type: 'UInt64' }]
export default schema(${JSON.stringify(refreshes)}.flatMap((refresh, i) => [
  table({ database, name: 't' + i, engine: 'MergeTree()', orderBy: ['n'], columns }),
  materializedView({ database, name: 'mv' + i, to: { database, name: 't' + i }, refresh, as: 'SELECT toUInt64(1) AS n SETTINGS max_threads = 1' }),
]))`)
    text('generate')
    text('migrate', ['--apply'])
    expect(json('drift')).toMatchObject({ drifted: false, objectDrift: [], unmanagedClauses: [] })

    await db.command(`ALTER TABLE ${database}.mv0 MODIFY REFRESH EVERY 3 HOUR`)
    expect(json('drift')).toMatchObject({
      drifted: true,
      objectDrift: [{ code: 'refresh_mismatch', object: `${database}.mv0`, expected: 'REFRESH EVERY 90 MINUTE', actual: 'REFRESH EVERY 3 HOUR' }],
    })
    expect(json('check', [], 1)).toMatchObject({ failedChecks: ['schema_drift'], driftReasonCounts: { refresh_mismatch: 1 } })
  } finally {
    await dropDatabase(db, database)
  }
}, TIMEOUT_MS)
