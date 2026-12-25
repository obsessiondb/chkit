import { expect, test } from 'bun:test'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { canonicalizeSqlFragments } from '@chkit/clickhouse'
import { table } from '@chkit/core'
import { collectTableSqlFragments, compareTableShape } from '../commands/drift/compare.js'

import { createFixture } from './drift-fixture.js'
import {
  CORE_ENTRY, createJournalTableName, createLiveExecutor, createPrefix, formatTestDiagnostic,
  getLiveEnv, quoteIdent, waitForRows, waitForTable,
} from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'

test('the server formats a whole TTL list without losing targets, predicates, codecs or order', async () => {
  const move = "ts + INTERVAL 1 DAY TO VOLUME 'default', ts + INTERVAL 2 DAY DELETE"
  const stored = "ts + toIntervalDay(1) TO VOLUME 'default', ts + toIntervalDay(2)"
  const compress = 'ts + INTERVAL 1 DAY RECOMPRESS CODEC(ZSTD(1)), ts + INTERVAL 2 DAY DELETE WHERE '
  const conditional = 'ts + toIntervalDay(1) RECOMPRESS CODEC(ZSTD(1)), ts + toIntervalDay(2) WHERE '
  const group = 'ts + INTERVAL 1 DAY GROUP BY id, y SET a = sum(a), b = min(b), ts + INTERVAL 2 DAY DELETE'
  const filtered = (label: string) => `ts + toIntervalDay(1) WHERE label = ${label}, ts + toIntervalDay(2) TO VOLUME 'default'`
  const pairs = [
    [move, stored, true],
    [`${stored} DELETE`, stored, true],
    [`${compress}label = 'x'`, `${conditional}label = 'x'`, true],
    [`${compress}label = $q$A,  B$q$`, `${conditional}label = 'A,  B'`, true],
    [filtered("'A\tB'"), filtered("'A\\tB'"), true],
    [filtered("'A\nB'"), filtered("'A\\nB'"), true],
    [filtered("'A\\\\  B'"), filtered("'A\\\\\\x20\\x20B'"), true],
    [filtered("$$A  B$$"), filtered("'A\\x20\\x20B'"), true],
    [filtered("'A  B\\xZZ'"), filtered("'A B\\xZZ'"), false],
    ["ts + INTERVAL 2 DAY DELETE WHERE label = '\\xEF\\xBF\\xBD'", "ts + toIntervalDay(2) WHERE label = '�'", true],
    ["ts + INTERVAL 2 DAY DELETE WHERE label = '\\xFF'", "ts + toIntervalDay(2) WHERE label = '\\xFE'", false],
    ["ts + INTERVAL 2 DAY DELETE WHERE label = '\\xFF'", "ts + toIntervalDay(2) WHERE label = '�'", false],
    [move, stored.replace('default', 'archive'), false],
    [move, stored.replace('VOLUME', 'DISK'), false],
    [move, stored.replace('Day(2)', 'Day(3)'), false],
    [move, "ts + toIntervalDay(2), ts + toIntervalDay(1) TO VOLUME 'default'", false],
    [`${compress}label = 'x'`, `${conditional}label = 'y'`, false],
    [`${compress}label = 'x'`, `${conditional.replace('ZSTD(1)', 'ZSTD(2)')}label = 'x'`, false],
    [`${compress}label = $$A,  B$$`, `${conditional}label = 'A, B'`, false],
    [`${compress}label = "A,  B"`, `${conditional}label = "A, B"`, false],
    [group, group.replace('id, y', 'id'), false],
    [group, group.replace('min(b)', 'max(b)'), false],
    [move, `${stored} WHERE (`, false],
  ] as const
  const cases = pairs.map(([sql, ttl, equal]) => ({
    expected: table({ database: 'app', name: 'events', columns: [], engine: 'MergeTree()', orderBy: [], ttl: sql }),
    actual: { engine: 'MergeTree()', columns: [], settings: {}, indexes: [], projections: [], ttl },
    equal,
  }))
  const db = createLiveExecutor(getLiveEnv())
  try {
    const queries = cases.flatMap(({ expected, actual }) => collectTableSqlFragments(expected, actual).queries)
    const formatted = await canonicalizeSqlFragments(db, queries, { wrap: false })
    for (const { expected, actual, equal } of cases) {
      const drift = compareTableShape(expected, actual, {
        expression: () => null, query: sql => formatted.get(sql) ?? null,
      })
      expect(drift?.ttlMismatch ?? false, `${expected.ttl} vs ${actual.ttl}`).toBe(!equal)
    }
  } finally {
    await db.close()
  }
}, 60_000)

test('expiry with DELETE and type aliases round-trip, but predicate and width changes drift', async () => {
  const live = getLiveEnv()
  const db = createLiveExecutor(live)
  const database = live.clickhouseDatabase
  const name = `${createPrefix('expiry')}events`
  const journal = createJournalTableName('expiry')
  const fixture = await createFixture({ database, usersTableName: name })
  const object = `${quoteIdent(database)}.${quoteIdent(name)}`
  function run(args: string[], code = 0) {
    const result = spawnWithTimeout(
      ['node', join(import.meta.dir, '../../dist/bin/chkit.js'), ...args, '--config', fixture.configPath, '--json'],
      { cwd: fixture.dir, env: { CHKIT_JOURNAL_TABLE: journal } }
    )
    if (result.exitCode !== code) throw new Error(formatTestDiagnostic(args.join(' '), result))
    return JSON.parse(result.stdout)
  }

  try {
    await writeFile(fixture.schemaPath, `import { schema, table } from '${CORE_ENTRY}'
export default schema(table({
  database: '${database}', name: '${name}', engine: 'MergeTree()', orderBy: ['ts'],
  columns: [
    { name: 'ts', type: 'DateTime' },
    { name: 'id', type: 'BIGINT' },
    { name: 'active', type: 'Boolean' },
    { name: 'tag', type: 'VARCHAR' },
    { name: 'label', type: 'VARCHAR(255)' },
    { name: 'size', type: 'INT(11) UNSIGNED' },
    { name: 'ratio', type: 'FLOAT(10,2)' },
    { name: 'amount', type: 'NUMERIC(010, 02)' },
    { name: 'price', type: 'DEC' },
    { name: 'total', type: 'FIXED(18)' },
    { name: 'counted', type: 'UInt64(16)' },
    { name: 'values', type: 'Array(Nullable(BIGINT))' },
    { name: 'd32', type: 'Decimal32(+2)' },
    { name: 'd64', type: 'Decimal64(4)' },
    { name: 'd128', type: 'Decimal128(8)' },
    { name: 'd256', type: 'Decimal256(1_2)' },
    { name: 'prices', type: 'Array(Decimal32(0x2))' },
    { name: 'quote', type: 'Tuple(px Decimal32(2),t UInt32)' },
    { name: 'small', type: "Enum('ok'=1,'off'=2)" },
    { name: 'wide', type: "Enum('ok'=128,'off'=-1)" },
    { name: 'steps', type: "Array(Enum('new'=0x7E,'ready','done'))" },
    { name: 'forced', type: "Enum16('idle'=3,'ok'=1)" },
    { name: 'padded', type: 'Nullable(Decimal64(02))' },
  ],
  ttl: "ts + INTERVAL 1 DAY DELETE WHERE tag = 'DELETE WHERE'",
}))
`)
    run(['generate'])
    expect(run(['generate', '--dryrun']).operationCount).toBe(0)
    run(['migrate', '--apply'])
    await waitForTable(db, database, name)
    const scope = ['--table', `${database}.${name}`]
    expect(run(['drift', ...scope])).toMatchObject({ drifted: false, tableDrift: [] })
    expect(run(['check', '--strict', ...scope])).toMatchObject({ ok: true, drifted: false })

    await db.command(`INSERT INTO ${object} (ts, id, active, tag, values) SELECT now() - INTERVAL 2 DAY, 1, true, 'DELETE WHERE', [1]
      UNION ALL SELECT now() - INTERVAL 2 DAY, 2, false, 'keep', [2]
      UNION ALL SELECT now(), 3, true, 'DELETE WHERE', [3]`)
    await db.command(`ALTER TABLE ${object} MATERIALIZE TTL`)
    await waitForRows<{ id: string }>(db, `SELECT toString(id) AS id FROM ${object} ORDER BY id`,
      (rows) => rows.map((row) => row.id).join(',') === '2,3', 'expired matching row removed')

    await db.command(`ALTER TABLE ${object} MODIFY COLUMN id Int32, MODIFY COLUMN price Decimal(11,0),
      MODIFY COLUMN d32 Decimal(9,3), MODIFY COLUMN d64 Decimal(17,4),
      MODIFY COLUMN small Enum16('ok'=1,'off'=2), MODIFY COLUMN prices Array(Nullable(Decimal32(2))),
      MODIFY COLUMN total Decimal(18,1), MODIFY TTL ts + INTERVAL 1 DAY WHERE tag = 'keep'`)
    await waitForRows<{ create_table_query: string }>(db,
      `SELECT create_table_query FROM system.tables WHERE database = '${database}' AND name = '${name}'`,
      (rows) => rows[0]?.create_table_query.includes("'keep'") === true, 'changed TTL predicate')
    expect(run(['drift', ...scope])).toMatchObject({
      drifted: true, tableDrift: [{ changedColumns: ['d32', 'd64', 'id', 'price', 'prices', 'small', 'total'], ttlMismatch: true }],
    })
    expect(run(['check', '--strict', ...scope], 1)).toMatchObject({ failedChecks: ['schema_drift'] })
  } finally {
    await db.command(`DROP TABLE IF EXISTS ${object}`)
    await db.command(`DROP TABLE IF EXISTS ${quoteIdent(database)}.${quoteIdent(journal)}`)
    await db.close()
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 240_000)
