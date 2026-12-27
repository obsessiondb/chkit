import { expect, test } from 'bun:test'
import { type ColumnInput, planDiff, sql, table, toCreateSQL, validateDefinitions } from './index.js'

const base = { database: 'app', name: 'events', engine: 'MergeTree', orderBy: ['id'] }
const keys: ColumnInput[] = [{ name: 'id', type: 'UInt64' }, { name: 'ts', type: 'DateTime' }]
const s = { name: 's', type: 'String', default: 'x', comment: 'c', codec: { kind: 'ZSTD', level: 3 } } as const
const ttl = 'ts + INTERVAL 1 DAY'
const events = (...columns: ColumnInput[]) => table({ ...base, columns: [...keys, ...columns] })
const plan = (from: ColumnInput[], to: ColumnInput[]) =>
  planDiff([events(...from)], [events(...to)]).operations.map((op) => [op.risk, op.sql.replace('ALTER TABLE app.events ', '')])

test('renders after the codec, from a string or a fragment, without its comments', () => {
  const column = "`s` String DEFAULT 'x' COMMENT 'c' CODEC(ZSTD(3)) TTL"
  expect(toCreateSQL(events({ ...s, ttl: `${ttl} -- one day` }))).toContain(`${column} ts + INTERVAL 1 DAY\n`)
  expect(events({ ...s, ttl: sql`${sql.id('ts')} + toIntervalDay(${2})` }).columns[2]?.ttl).toBe('`ts` + toIntervalDay(2)')
  expect(plan([], [{ ...s, ttl }])).toEqual([['safe', `ADD COLUMN IF NOT EXISTS ${column} ${ttl};`]])
})

test('adds, changes and removes the TTL and keeps it when another property changes', () => {
  const full = "MODIFY COLUMN `s` String DEFAULT 'x' COMMENT 'c' CODEC(ZSTD(3)) TTL"
  const remove = ['caution', 'MODIFY COLUMN `s` REMOVE TTL;']
  expect(plan([s], [{ ...s, ttl }])).toEqual([['caution', `${full} ${ttl};`]])
  expect(plan([{ ...s, ttl }], [{ ...s, ttl: 'ts + INTERVAL 2 DAY' }])).toEqual([['caution', `${full} ts + INTERVAL 2 DAY;`]])
  expect(plan([{ ...s, ttl }], [{ ...s, ttl: 'ts  +  INTERVAL 1 DAY' }])).toEqual([])
  expect(plan([{ ...s, ttl }], [s])).toEqual([remove])
  expect(plan([{ ...s, ttl }], [{ ...s, ttl, type: 'LowCardinality(String)' }]))
    .toEqual([['caution', `${full.replace(' String', ' LowCardinality(String)')} ${ttl};`]])
  expect(plan([{ ...s, ttl }], [{ ...s, ttl, comment: 'd' }])).toEqual([['safe', "COMMENT COLUMN `s` 'd';"]])
  expect(plan([{ ...s, ttl }], [{ ...s, codec: undefined, comment: undefined }])).toEqual([
    ['safe', 'MODIFY COLUMN `s` REMOVE COMMENT;'], ['caution', 'MODIFY COLUMN `s` REMOVE CODEC;'], remove,
  ])
  expect(plan([{ ...s, ttl }], [{ ...s, codec: { kind: 'LZ4' } }]))
    .toEqual([remove, ['caution', "MODIFY COLUMN `s` String DEFAULT 'x' COMMENT 'c' CODEC(LZ4);"]])
})

test('a snapshot and schema without the TTL never plan its removal', () => {
  expect(plan([s], [s])).toEqual([])
  expect(plan([s], [{ ...s, type: 'LowCardinality(String)' }]).flat().join()).not.toContain('TTL')
})

test('keeps significant spaces in literals', () => {
  const spaced = (gap: string) => ({ ...s, ttl: `ts + toIntervalDay(if(s = 'a${gap}b', 1, 2))` })
  expect(plan([spaced(' ')], [spaced('  ')])[0]?.[1]).toContain("'a  b'")
})

test('orders the TTL after the columns it reads and before their removal', () => {
  const until = { name: 'until', type: 'DateTime' }
  const read = { ...s, ttl: 'until' }
  expect(plan([], [read, until]).map(([, statement]) => statement?.split(' ')[5])).toEqual(['`until`', '`s`'])
  expect(plan([read, until], [s]).map(([, statement]) => statement)).toEqual([
    'MODIFY COLUMN `s` REMOVE TTL;', 'DROP COLUMN IF EXISTS `until`;',
  ])
  expect(plan([s, { ...until, type: 'String' }], [read, until]).map(([, statement]) => statement?.split(' ')[2])).toEqual(['`until`', '`s`'])
})

test('adds and drops columns that read each other through a TTL', () => {
  const pairs: ColumnInput[][] = [
    [{ name: 'body', type: 'String', ttl: 'expires' }, { name: 'expires', type: 'DateTime', defaultKind: 'MATERIALIZED', default: { expression: 'toDateTime(length(body))' } }],
    [{ name: 'expires', type: 'DateTime', default: { expression: 'toDateTime(length(z))' } }, { name: 'z', type: 'String', ttl: 'expires' }],
  ]
  for (const pair of pairs) {
    const reader = pair.find((column) => column.ttl)?.name
    expect(plan([], pair).map(([, statement]) => statement)).toEqual([
      `ADD COLUMN IF NOT EXISTS \`${reader}\` String;`,
      expect.stringContaining('ADD COLUMN IF NOT EXISTS `expires` DateTime'),
      `MODIFY COLUMN \`${reader}\` String TTL expires;`,
    ])
    expect(plan(pair, [])).toEqual([
      ['caution', `MODIFY COLUMN \`${reader}\` REMOVE TTL;`],
      ['danger', 'DROP COLUMN IF EXISTS `expires`;'],
      ['danger', `DROP COLUMN IF EXISTS \`${reader}\`;`],
    ])
  }
  const mutual = [{ name: 'a', type: 'DateTime', ttl: 'b' }, { name: 'b', type: 'DateTime', ttl: 'a' }]
  expect(plan([], mutual).map(([, statement]) => statement?.split(' ')[0])).toEqual(['ADD', 'ADD', 'MODIFY', 'MODIFY'])
  expect(plan(mutual, []).map(([, statement]) => statement?.split(' ').at(-1))).toEqual(['TTL;', 'TTL;', '`a`;', '`b`;'])
})

test('a type change and the TTL rewritten for it start with one ALTER, whichever name sorts first', () => {
  for (const name of ['a', 'z']) {
    const read = (type: string, expression: string) => [{ name, type }, { ...s, ttl: `${expression} + INTERVAL 1 DAY` }]
    const operations = plan(read('UInt32', `toDateTime(${name})`), read('DateTime', name))
    expect(operations[0]?.[1]).toContain(`MODIFY COLUMN \`${name}\` DateTime`)
    expect(operations[0]?.[1]).toContain(`TTL ${name} + INTERVAL 1 DAY`)
  }
})

test('rejects only what every ClickHouse version rejects', () => {
  const problems = (column: ColumnInput, options = {}) =>
    validateDefinitions([{ ...table({ ...base, columns: [...keys, column] }), ...options }]).map((issue) => issue.code)
  const n = { name: 'n', type: 'UInt64', ttl }
  const rejected = ['invalid_column_ttl']
  for (const options of [
    { orderBy: ['n'], primaryKey: ['n'] },
    { orderBy: ['id', 'intHash32(n)'] },
    { partitionBy: '(toYYYYMM(ts), n % 8)' },
    { engine: 'Memory', orderBy: [], primaryKey: [] },
  ]) expect(problems(n, options)).toEqual(rejected)
  for (const expression of ['', ' -- none', `${ttl} DELETE`, `${ttl} WHERE id = 1`, `${ttl} TO DISK 'cold'`, `${ttl}, x UInt8`, `${ttl})`]) {
    expect(problems({ ...n, ttl: expression }), expression).toEqual(rejected)
  }
  expect(problems({ ...n, defaultKind: 'EPHEMERAL' })).toEqual(rejected)

  expect(problems(n, { engine: 'EmbeddedRocksDB' })).toEqual([])
  expect(problems({ ...n, defaultKind: 'EPHEMERAL', default: 1 })).toEqual([])
  expect(problems({ ...n, defaultKind: 'ALIAS', default: { expression: 'id' } })).toEqual([])
  expect(problems({ ...n, name: 'to', type: 'DateTime', ttl: 'to + INTERVAL 1 DAY' })).toEqual([])
  // A unit named like the column does not read it.
  expect(problems({ ...n, name: 'day' }, { partitionBy: 'toStartOfInterval(ts, INTERVAL 1 day)' })).toEqual([])
})
