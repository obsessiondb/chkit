import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import plans from '../../../test/fixtures/cutover-plans.json'

import {
  cutoverNames,
  formatCutoverMetadata,
  parseCutoverMetadata,
  parseCutoverRequest,
  planCutover,
  type CutoverOptions,
} from './cutover.js'
import { ChxValidationError, materializedView, table, type SchemaDefinition, type TableDefinition } from './model.js'
import { applyOnClusterToPlan } from './on-cluster.js'
import { STRICT_READ_SETTINGS } from './read-settings.js'
import { splitSqlStatements } from './sql-splitter.js'

const columns = [
  { name: 'id', type: 'UInt64' },
  { name: 'user_id', type: 'UInt64' },
  { name: 'payload', type: 'String' },
]

function events(overrides: Partial<TableDefinition> = {}): TableDefinition {
  return table({
    database: 'app',
    name: 'events',
    engine: 'MergeTree',
    columns,
    primaryKey: ['id'],
    orderBy: ['id'],
    ...overrides,
  })
}

const OLD = events()
const NEW = events({ primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] })
const OPTIONS: CutoverOptions = { copy: 'migration', oldTable: 'keep', stamp: '20261024120000' }
const REQUEST = { database: 'app', table: 'events', key: ['id'] }

function plan(input: {
  oldDef?: TableDefinition
  newDef?: TableDefinition
  options?: Partial<CutoverOptions>
  key?: string[]
  definitions?: SchemaDefinition[]
} = {}) {
  const newDef = input.newDef ?? NEW
  return planCutover({
    oldDef: input.oldDef ?? OLD,
    newDef,
    request: { ...REQUEST, key: input.key ?? REQUEST.key },
    options: { ...OPTIONS, ...input.options },
    definitions: input.definitions ?? [newDef],
  })
}

function messages(run: () => unknown): string[] {
  try {
    run()
  } catch (error) {
    if (error instanceof ChxValidationError) return error.issues.map((issue) => issue.message)
    throw error
  }
  throw new Error('expected a ChxValidationError')
}

// chkit-py's test_cutover.py checks the same operations (a hash of each one's SQL), so the live scenarios in
// packages/cli/src/test/cutover*.e2e.test.ts cover its SQL too.
// After an intended change of the SQL, copy the received operations into the fixture.
test.each(plans)('plans the shared cutover of $name', ({ columns, change, copy, oldTable, operations }) => {
  const oldDef = events({ columns: columns as TableDefinition['columns'] })
  const newDef = { ...oldDef, ...(change as Partial<TableDefinition>) }
  const planned = plan({ oldDef, newDef, options: { copy, oldTable } as CutoverOptions }).operations
  expect(planned.map(({ type, key, risk, mode, sql, beforeRetry }) => {
    const hash = createHash('sha256').update([risk, mode ?? '', sql, beforeRetry ?? ''].join('\n')).digest('hex')
    return `${type} ${key} ${hash}`
  })).toEqual(operations)
})

describe('parseCutoverRequest', () => {
  test('reads the table and its key columns', () => {
    expect(parseCutoverRequest('app.events=id')).toEqual({ database: 'app', table: 'events', key: ['id'] })
    expect(parseCutoverRequest(' app.events = user_id, id ')).toEqual({ database: 'app', table: 'events', key: ['user_id', 'id'] })
  })

  test('trims JavaScript whitespace', () => {
    // chkit-py's test_name_trim.py asserts the same (#580).
    expect(parseCutoverRequest('\ufeffapp.events\ufeff=\ufeffid\x85, \x1cuser_id')).toEqual({
      database: 'app',
      table: 'events',
      key: ['id\x85', '\x1cuser_id'],
    })
  })

  test('requires a key, because the key is the boundary between mirrored and copied rows', () => {
    expect(() => parseCutoverRequest('app.events')).toThrow('--cutover app.events needs the columns that identify a row')
    expect(() => parseCutoverRequest('app.events=')).toThrow('needs the columns that identify a row')
  })

  test('requires a qualified table', () => {
    expect(() => parseCutoverRequest('events=id')).toThrow('Expected <database>.<table>=<key column>')
  })
})

describe('cutover metadata', () => {
  test('round-trips through the snapshot table comment', () => {
    const metadata = {
      chkitCutover: 1 as const,
      database: 'app',
      table: 'events',
      shadow: 'events__cutover_1',
      snapshot: 'events__cutover_1_snapshot',
      key: ['id'],
      columns: ['id', 'payload'],
    }
    expect(parseCutoverMetadata(formatCutoverMetadata(metadata))).toEqual(metadata)
  })

  test('ignores a comment that is not cutover metadata', () => {
    expect(parseCutoverMetadata('events table')).toBeUndefined()
    expect(parseCutoverMetadata('chkit cutover {"chkitCutover":2}')).toBeUndefined()
    expect(parseCutoverMetadata('chkit cutover not json')).toBeUndefined()
  })
})

describe('planCutover', () => {
  test('names its temporary objects after the table and the migration stamp', () => {
    expect(cutoverNames('events', '20261024120000')).toEqual({
      shadow: 'events__cutover_20261024120000',
      mirror: 'events__cutover_20261024120000_mirror',
      snapshot: 'events__cutover_20261024120000_snapshot',
      reconcile: 'events__cutover_20261024120000_reconcile',
      previous: 'events_previous',
    })
  })

  test('mirrors, snapshots, copies, verifies and swaps in that order', () => {
    const cutover = plan()
    expect(cutover.operations.map((op) => [op.type, op.key, op.risk, op.mode ?? 'sync'])).toEqual([
      ['cutover_validate', 'table:app.events:cutover:start', 'caution', 'sync'],
      ['create_table', 'table:app.events__cutover_20261024120000', 'safe', 'sync'],
      ['create_materialized_view', 'materialized_view:app.events__cutover_20261024120000_mirror', 'caution', 'sync'],
      ['cutover_wait_for_inserts', 'table:app.events:cutover:mirror_barrier', 'safe', 'barrier'],
      ['create_table', 'table:app.events__cutover_20261024120000_snapshot', 'safe', 'sync'],
      ['cutover_snapshot', 'table:app.events:cutover:snapshot', 'caution', 'sync'],
      ['cutover_wait_for_inserts', 'table:app.events:cutover:snapshot_barrier', 'safe', 'barrier'],
      ['cutover_copy', 'table:app.events:cutover:copy', 'caution', 'async'],
      ['cutover_verify', 'table:app.events:cutover:verify', 'caution', 'sync'],
      ['cutover_validate', 'table:app.events:cutover:before_exchange', 'caution', 'sync'],
      ['exchange_tables', 'table:app.events', 'caution', 'sync'],
      ['cutover_wait_for_inserts', 'table:app.events:cutover:swap_barrier', 'safe', 'barrier'],
      ['drop_materialized_view', 'materialized_view:app.events__cutover_20261024120000_mirror', 'caution', 'sync'],
      ['cutover_validate', 'table:app.events:cutover:after_exchange', 'caution', 'sync'],
      ['cutover_wait_for_inserts', 'table:app.events:cutover:exchange_barrier', 'safe', 'barrier'],
      ['cutover_reconcile', 'table:app.events:cutover:reconcile_unmirrored', 'caution', 'async'],
      ['create_table', 'table:app.events__cutover_20261024120000_reconcile', 'safe', 'sync'],
      ['cutover_reconcile', 'table:app.events:cutover:reconcile', 'caution', 'async'],
      ['cutover_attach', 'table:app.events:cutover:attach_reconciled', 'caution', 'sync'],
      ['drop_table', 'table:app.events__cutover_20261024120000_reconcile', 'caution', 'sync'],
      ['alter_table_rename_table', 'table:app.events_previous:rename_table', 'caution', 'sync'],
      ['drop_table', 'table:app.events__cutover_20261024120000_snapshot', 'caution', 'sync'],
    ])
  })

  test('strict creation keeps every internal cutover table retryable', () => {
    const { operations } = plan({ newDef: { ...NEW, createMode: 'strict' } })
    const creates = operations.filter(op => op.type === 'create_table')
    expect(creates).toHaveLength(3)
    for (const op of creates) expect(op.sql).toStartWith('CREATE TABLE IF NOT EXISTS ')
  })

  test('creates the shadow with the new layout and the snapshot AS the table, as the server stores it (#524)', () => {
    // chkit-py's test_cutover.py asserts the same.
    const { operations } = plan()
    const [, shadow, , , snapshot] = operations
    expect(operations.map((op) => op.sql).join('\n')).not.toContain('flatten_nested')
    expect(shadow?.sql).toContain('CREATE TABLE IF NOT EXISTS app.events__cutover_20261024120000')
    expect(shadow?.sql).toContain('ORDER BY (`user_id`, `id`)')
    expect(snapshot?.sql).toStartWith(
      `CREATE TABLE IF NOT EXISTS app.events__cutover_20261024120000_snapshot AS app.events\nCOMMENT 'chkit cutover {"chkitCutover":1,"database":"app","table":"events"`
    )
  })

  test('creates a Replicated snapshot AS the table only when the replication path has {uuid}', () => {
    // ClickHouse expands {table} when it creates a table, so a copy could share its path.
    const snapshotOf = (engine: string) => {
      const cutover = plan({ oldDef: { ...OLD, engine }, newDef: { ...NEW, engine }, options: { cluster: 'c2' } })
      const ops = applyOnClusterToPlan({ operations: cutover.operations, riskSummary: { safe: 0, caution: 0, danger: 0 }, renameSuggestions: [] }, 'c2').operations
      return ops.find((op) => op.key === 'table:app.events__cutover_20261024120000_snapshot')?.sql ?? ''
    }
    expect(snapshotOf("ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')")).toStartWith(
      "CREATE TABLE IF NOT EXISTS app.events__cutover_20261024120000_snapshot ON CLUSTER 'c2' AS app.events\nCOMMENT "
    )
    for (const engine of ["ReplicatedMergeTree('/clickhouse/tables/{shard}/{database}/{table}', '{replica}')", 'ReplicatedMergeTree']) {
      expect(snapshotOf(engine)).toContain(`ENGINE = ${engine}`)
      expect(snapshotOf(engine)).toContain('ORDER BY (`id`)')
    }
  })

  test('checks the table stores the columns of the old definition, no more and no fewer, before it creates anything', () => {
    // chkit-py's test_cutover.py asserts the same.
    const nested = [...columns, { name: 'meta', type: 'String' }, { name: 'n', type: 'Nested\u0085(x UInt8)' }] as TableDefinition['columns']
    const start = plan({ oldDef: events({ columns: nested }), newDef: events({ columns: nested, primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] }) }).operations[0]?.sql ?? ''
    const stored = "FROM system.columns WHERE database = 'app' AND table = 'events' AND default_kind NOT IN ('ALIAS', 'EPHEMERAL')"
    expect(start).toContain(`(SELECT countIf(has(['n'], name) AND startsWith(type, 'Nested(')) ${stored}) AS unflattened_nested`)
    expect(start).toContain("throwIf(max(unflattened_nested) > 0, 'app.events stores a Nested column as one column (created with flatten_nested = 0).")
    expect(start.indexOf('throwIf(max(unflattened_nested)')).toBeLessThan(start.indexOf('throwIf(max(undeclared_columns)'))
    expect(start).toContain(`(SELECT countIf(NOT (has(['id', 'user_id', 'payload', 'meta', 'n.x'], name) OR (has(['n'], name) AND startsWith(type, 'Nested(')))) ${stored}) AS undeclared_columns`)
    expect(start).toContain(
      `((SELECT count() FROM system.tables WHERE database = 'app' AND name = 'events') = 0 OR (SELECT hasAll(groupArray(name), ['id', 'user_id', 'payload', 'meta']) AND (hasAll(groupArray(name), ['n.x']) OR countIf(name = 'n' AND startsWith(type, 'Nested(')) > 0) ${stored})) AS declared_columns`
    )
    expect(start).toContain("throwIf(max(undeclared_columns) > 0, 'app.events stores a column that the schema does not declare")
    expect(start).toContain("throwIf(min(declared_columns) = 0, 'app.events lacks a column that the schema declares")
    expect(start).not.toContain('declared_key')
  })

  test('recognizes the Nested parent name only for an unflattened Nested type', () => {
    // chkit-py's test_cutover.py asserts the same.
    const nested = [...columns, { name: 'n', type: 'Nested(x UInt64)' }]
    const start = plan({
      oldDef: events({ columns: nested }),
      newDef: events({ columns: nested, primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] }),
      options: { oldTable: 'drop' },
    }).operations[0]?.sql ?? ''
    const declared = "(has(['id', 'user_id', 'payload', 'n.x'], name) OR (has(['n'], name) AND startsWith(type, 'Nested(')))"
    const live = "FROM system.columns WHERE database = 'app' AND table = 'events'"
    expect(start).toContain(`(SELECT countIf(NOT ${declared}) ${live} AND default_kind NOT IN ('ALIAS', 'EPHEMERAL')) AS undeclared_columns`)
    expect(start).toContain(
      `(SELECT countIf(${declared} AND NOT has([('id', 1), ('user_id', 1), ('payload', 1), ('n.x', 1), ('n', 1)], (name, toUInt8(default_kind NOT IN ('ALIAS', 'EPHEMERAL'))))) ${live}) AS column_kinds`
    )
  })

  test('checks the table stores the column types of the old definition, before it creates anything', () => {
    // The snapshot takes the types the server stores, and cityHash64 hides UInt32 vs UInt64.
    // chkit-py's test_cutover.py asserts the same.
    // ClickHouse stores Decimal64(2) as Decimal(18, 2), so the server renders the schema's types too.
    const typed = [...columns, { name: 'price', type: 'Decimal64(2)', nullable: true }, { name: 'n', type: 'Nested(x UInt8, `y z` Decimal64(2))' }] as TableDefinition['columns']
    const start = plan({ oldDef: events({ columns: typed }), newDef: events({ columns: typed, primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] }) }).operations[0]?.sql ?? ''
    // The server reads each type from a one-row format() table: defaultValueOfTypeName
    // fails for some types before ClickHouse 26.4.
    expect(start).toContain(
      "(SELECT countIf(has(['id', 'user_id', 'payload', 'price', 'n.x', 'n.y z'], name) AND NOT has([('id', replaceRegexpAll(replaceRegexpAll((SELECT toTypeName(c) FROM format(JSONEachRow, 'c UInt64', '{}')), ',\\n *', ', '), '\\n *', '')), ('user_id', replaceRegexpAll(replaceRegexpAll((SELECT toTypeName(c) FROM format(JSONEachRow, 'c UInt64', '{}')), ',\\n *', ', '), '\\n *', '')), ('payload', replaceRegexpAll(replaceRegexpAll((SELECT toTypeName(c) FROM format(JSONEachRow, 'c String', '{}')), ',\\n *', ', '), '\\n *', '')), ('price', replaceRegexpAll(replaceRegexpAll((SELECT toTypeName(c) FROM format(JSONEachRow, 'c Nullable(Decimal64(2))', '{}')), ',\\n *', ', '), '\\n *', '')), ('n.x', replaceRegexpAll(replaceRegexpAll((SELECT toTypeName(c) FROM format(JSONEachRow, 'c Array(UInt8)', '{}')), ',\\n *', ', '), '\\n *', '')), ('n.y z', replaceRegexpAll(replaceRegexpAll((SELECT toTypeName(c) FROM format(JSONEachRow, 'c Array(Decimal64(2))', '{}')), ',\\n *', ', '), '\\n *', ''))], (name, type))) FROM system.columns WHERE database = 'app' AND table = 'events' AND default_kind NOT IN ('ALIAS', 'EPHEMERAL')) AS mistyped_columns"
    )
    expect(start).not.toContain("concat('Nested('")
    expect(start).toContain("throwIf(max(mistyped_columns) > 0, 'app.events stores a column with another type than the schema declares")
  })

  test.each([['locally', undefined], ['on cluster c2', 'c2']])('sets the cutover type-check settings once on the outer query %s', (_label, cluster) => {
    // chkit-py's test_cutover.py asserts the same.
    const engine = cluster ? 'ReplicatedMergeTree' : 'MergeTree'
    const start = plan({
      oldDef: events({ engine }),
      newDef: events({ engine, primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] }),
      options: { cluster },
    }).operations[0]?.sql ?? ''
    const settings = start.match(/^.*\) SETTINGS (.*);$/s)?.[1]?.split(', ')
    expect(settings).toContain('input_format_force_null_for_omitted_fields = 0')
    expect(settings).toContain('data_type_default_nullable = 0')
    expect(start.split('input_format_force_null_for_omitted_fields')).toHaveLength(2)
    expect(start.split('data_type_default_nullable')).toHaveLength(2)
  })

  for (const cluster of [undefined, 'c2']) {
    test(`moves flattened Nested leaves ${cluster ? 'on a cluster' : 'locally'}`, () => {
      const nested = [...columns, { name: 'n', type: 'Nested(x UInt8, `y z` Decimal64(2))' }] as TableDefinition['columns']
      const engine = cluster ? 'ReplicatedMergeTree' : 'MergeTree'
      const settings = { index_granularity: 4096 }
      const cutover = plan({
        oldDef: events({ columns: nested, engine, settings }),
        newDef: events({ columns: nested, engine, settings, primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] }),
        options: { cluster },
      })
      const sqlOf = (key: string) => cutover.operations.find((op) => op.key === key)?.sql ?? ''
      const step = (name: string) => sqlOf(`table:app.events:cutover:${name}`)
      const mirror = sqlOf(`materialized_view:app.${cutover.names.mirror}`)
      const verify = step('verify')
      const snapshot = sqlOf(`table:app.${cutover.names.snapshot}`)
      for (const sql of [mirror, step('copy'), verify, step('reconcile_unmirrored'), step('reconcile')]) {
        expect(sql).toContain('`n.x`, `n.y z`')
        expect(sql).not.toContain('`n`')
      }
      expect(verify).toContain('cityHash64(tuple(`id`, `user_id`, `payload`, `n.x`, `n.y z`))')
      expect(cutover.columns).toEqual(['id', 'user_id', 'payload', 'n.x', 'n.y z'])
      expect(snapshot).toContain(`"columns":${JSON.stringify(cutover.columns)}`)
      expect(sqlOf(`table:app.${cutover.names.shadow}`)).toEndWith('SETTINGS index_granularity = 4096, flatten_nested = 1;')
      expect(sqlOf(`table:app.${cutover.names.reconcile}`)).toEndWith('SETTINGS index_granularity = 4096, flatten_nested = 1;')
      expect(cutover.retained?.settings).toEqual(settings)
      if (cluster) {
        expect(snapshot).toContain('SETTINGS index_granularity = 4096, flatten_nested = 1\nCOMMENT ')
        expect(step('start')).toContain("clusterAllReplicas('c2', view(")
        expect(step('start')).toContain('AS unflattened_nested')
      }
    })
  }

  test.each<[string, string[], string]>([
    ['“x” UInt8', ['n.x'], '`x` UInt8'],
    ['“a b” UInt8, c UInt8', ['n.a b', 'n.c'], '`a b` UInt8, c UInt8'],
    ['“a,b” UInt8, “c(” UInt8', ['n.a,b', 'n.c('], '`a,b` UInt8, `c(` UInt8'],
    ["“a'b” UInt8, “c`d” UInt8", ["n.a'b", 'n.c`d'], "`a'b` UInt8, `c\\`d` UInt8"],
    ['“a\\x41” UInt8', ['n.a\\x41'], '`a\\\\x41` UInt8'],
    ['“a--b” UInt8, “c/*d” UInt8', ['n.a--b', 'n.c/*d'], '`a--b` UInt8, `c/*d` UInt8'],
    ['“a“b” UInt8, “😀” UInt8', ['n.a“b', 'n.😀'], '`a“b` UInt8, `😀` UInt8'],
    ['“x”`UInt8`, `y`“UInt8”', ['n.x', 'n.y'], '`x` `UInt8`, `y` `UInt8`'],
    ["/* “ */ “x” Enum8('“' = 1), “y” UInt8", ['n.x', 'n.y'], "/* “ */ `x` Enum8('“' = 1), `y` UInt8"],
    ['s Enum8(‘’ = 0, ‘in-progress’ = 1)', ['n.s'], "s Enum8('' = 0, 'in-progress' = 1)"],
    ['s Enum8(‘(’ = 1), t Tuple(“), q(” UInt8)', ['n.s', 'n.t'], "s Enum8('(' = 1), t Tuple(`), q(` UInt8)"],
    ["s Enum8(‘a'\\x41’ = 1)", ['n.s'], "s Enum8('a\\'\\\\x41' = 1)"],
  ])('reads the curly quotes in Nested(%s) as ClickHouse does (#872)', (body, leaves, rendered) => {
    const nested = [...columns, { name: 'n', type: `Nested(${body})` }]
    const cutover = plan({
      oldDef: events({ columns: nested }),
      newDef: events({ columns: nested, primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] }),
    })
    expect(cutover.columns).toEqual(['id', 'user_id', 'payload', ...leaves])
    const shadow = cutover.operations.find((op) => op.key === `table:app.${cutover.names.shadow}`)?.sql
    expect(shadow).toContain(`\`n\` Nested(${rendered})`)
  })

  test.each([
    ['“a/*x” UInt64, “y*/b” UInt8', '“a/*x” UInt8, “y*/b” UInt8'],
    ['x Enum8(‘in progress’ = 1)', 'x Enum8(‘in  progress’ = 1)'],
  ])('refuses the type change from Nested(%s) to Nested(%s)', (before, after) => {
    expect(messages(() => plan({
      oldDef: events({ columns: [...columns, { name: 'n', type: `Nested(${before})` }] }),
      newDef: events({
        columns: [...columns, { name: 'n', type: `Nested(${after})` }],
        primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'],
      }),
    }))).toEqual([expect.stringContaining('column n changes type')])
  })

  test('reads a line break after a curly-quoted Nested field name as no type change', () => {
    expect(plan({
      oldDef: events({ columns: [...columns, { name: 'n', type: 'Nested(“a--b” UInt8)' }] }),
      newDef: events({
        columns: [...columns, { name: 'n', type: 'Nested(“a--b”\nUInt8)' }],
        primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'],
      }),
    }).columns).toEqual(['id', 'user_id', 'payload', 'n.a--b'])
  })

  test('splits a cutover migration with delimiters in curly-quoted Nested field names into its operations', () => {
    const nested = [...columns, { name: 'n', type: 'Nested(“a;b” UInt8, “c--d” UInt8)' }]
    const { operations } = plan({
      oldDef: events({ columns: nested }),
      newDef: events({ columns: nested, primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] }),
    })
    expect(splitSqlStatements(operations.map((op) => op.sql).join('\n'))).toEqual(operations.map((op) => op.sql))
  })

  test.each([
    '`Nested` /* comment */ (1 UInt8)',
    'Nested(x UInt64) -- comment',
    'Nested()',
    'Nested(‘x’ UInt8)',
    'Nested(“x UInt8)',
  ])('refuses an unreadable column of type %s', (type) => {
    const nested = [...columns, { name: 'n', type }]
    expect(messages(() => plan({
      oldDef: events({ columns: nested }),
      newDef: events({ columns: nested, primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] }),
    }))).toEqual(['Cannot cut over app.events: column n is Nested, but chkit cannot read its fields, so the mirror could not list its columns.'])
  })

  test.each<Pick<TableDefinition['columns'][number], 'defaultKind' | 'default'>>([
    { defaultKind: 'ALIAS', default: { expression: 'arrayZip([toString(id)])' } },
    { defaultKind: 'MATERIALIZED', default: { expression: 'arrayZip([toString(id)])' } },
    { defaultKind: 'EPHEMERAL' },
    { defaultKind: 'DEFAULT' },
    { default: '' },
  ])('refuses a Nested column with default attributes %o', (attributes) => {
    const nested = [...columns, { name: 'n', type: 'Nested(x String)', ...attributes }]
    const oldDef = { ...OLD, columns: nested }
    const newDef = { ...NEW, columns: nested }
    for (const input of [{ oldDef }, { newDef }, { oldDef, newDef }]) {
      expect(messages(() => plan(input))).toEqual([
        'Cannot cut over app.events: column n is Nested with a DEFAULT, MATERIALIZED, ALIAS or EPHEMERAL expression; a cutover copies only plain Nested columns.',
      ])
    }
  })

  test('checks the live type when a flattened leaf shares a declared Nested name', () => {
    const nested = [...columns, { name: 'a', type: 'Nested(b UInt64)' }, { name: 'a.b', type: 'Nested(c UInt64)' }]
    const start = plan({ oldDef: { ...OLD, columns: nested }, newDef: { ...NEW, columns: nested } }).operations[0]?.sql
    expect(start).toContain("countIf(has(['a', 'a.b'], name) AND startsWith(type, 'Nested('))")
    expect(start).toContain("hasAll(groupArray(name), ['a.b.c']) OR countIf(name = 'a.b' AND startsWith(type, 'Nested(')) > 0")
  })

  test('refuses stored leaf overlaps with different declarations in either direction', () => {
    const nested = [...columns, { name: 'n', type: 'Nested(x UInt64, y UInt64)' }]
    const plain = [...columns, { name: 'n.x', type: 'Array(UInt64)' }, { name: 'n.y', type: 'Array(UInt64)' }]
    for (const [oldColumns, newColumns] of [[nested, plain], [plain, nested]] as const) {
      expect(messages(() => plan({ oldDef: { ...OLD, columns: oldColumns }, newDef: { ...NEW, columns: newColumns } }))).toEqual(
        ['n.x', 'n.y'].map((name) => `Cannot cut over app.events: column ${name} is stored in both the old and the new table, but declared differently, so the cutover would not copy it. Declare it the same way in both.`)
      )
    }
  })

  test('pins shadow and reconcile when only the new definition declares Nested', () => {
    const nested = [...columns, { name: 'n', type: 'Nested(x UInt64)' }]
    const { names, operations } = plan({ newDef: { ...NEW, columns: nested } })
    for (const name of [names.shadow, names.reconcile]) {
      expect(operations.find((op) => op.key === `table:app.${name}`)?.sql).toContain('flatten_nested = 1;')
    }
    const start = operations[0]?.sql
    expect(start).toContain("(toUInt32OrZero(splitByChar('.', version())[1]) * 100 + toUInt32OrZero(splitByChar('.', version())[2]) >= 2501) AS flatten_nested_version")
    expect(start).toContain("throwIf(min(flatten_nested_version) = 0, 'app.events: the cutover of a table with Nested columns creates its tables with flatten_nested = 1, which ClickHouse accepts in CREATE TABLE from version 25.1. Nothing was created or copied. Upgrade ClickHouse, or cut the table over by hand.')")
    expect(start).not.toContain('unflattened_nested')
  })

  test('checks an old Nested column that will not be copied, and pins only a snapshot from the definition', () => {
    const nested = [...columns, { name: 'n', type: 'Nested(x UInt64)' }]
    const local = plan({ oldDef: { ...OLD, columns: nested } })
    expect(local.operations[0]?.sql).toContain('AS unflattened_nested')
    expect(local.operations[0]?.sql).not.toContain('flatten_nested_version')

    const engine = 'ReplicatedMergeTree'
    const { names, operations } = plan({ oldDef: { ...OLD, columns: nested, engine }, newDef: { ...NEW, engine }, options: { cluster: 'c2' } })
    const sqlOf = (name: string) => operations.find((op) => op.key === `table:app.${name}`)?.sql
    expect(operations[0]?.sql).toContain("countIf(has(['n'], name) AND startsWith(type, 'Nested('))")
    expect(operations[0]?.sql).toContain('AS flatten_nested_version')
    expect(operations[0]?.sql).toContain("FROM clusterAllReplicas('c2', view(")
    expect(sqlOf(names.snapshot)).toContain('flatten_nested = 1\nCOMMENT ')
    expect(sqlOf(names.shadow)).not.toContain('flatten_nested')
    expect(sqlOf(names.reconcile)).not.toContain('flatten_nested')
  })

  const explicitFlattenNestedGuard = "throwIf(min(flatten_nested_version) = 0, 'app.events: the schema sets flatten_nested, and the cutover creates its tables with that setting, which ClickHouse accepts in CREATE TABLE from version 25.1. Nothing was created or copied. Upgrade ClickHouse, or cut the table over by hand.')"

  const flattenNestedKeys = [
    'flatten_nested',
    '`flatten_nested`',
    '"flatten_nested"',
    '“flatten_nested”',
    '`\\x66latten_nested`',
    'flatten_nested /* c */',
    '\ufeffflatten_nested',
    '\u0085flatten_nested\u200b',
  ].flatMap((key) => [0, 1].map((value) => [key, value] as const))

  test.each([0, 1])(
    'checks ClickHouse 25.1 when the new definition sets flatten_nested = %d',
    (value) => {
      const start = plan({ newDef: { ...NEW, settings: { flatten_nested: value } } }).operations[0]?.sql
      expect(start).toContain("(toUInt32OrZero(splitByChar('.', version())[1]) * 100 + toUInt32OrZero(splitByChar('.', version())[2]) >= 2501) AS flatten_nested_version")
      expect(start).toContain(explicitFlattenNestedGuard)
    }
  )

  test.each(['MergeTree', 'ReplicatedMergeTree'])('checks old keys before comparing %s layouts', (engine) => {
    const oldDef = { ...OLD, engine, settings: { '`flatten_nested`': 0 } }
    expect(messages(() => plan({ oldDef, newDef: { ...OLD, engine } }))).toEqual([
      'In the previous snapshot, table:app.events has invalid settings key "`flatten_nested`". Write it as flatten_nested. Fix it in chkit/meta/snapshot.json and run generate again.',
    ])
  })

  test('checks explicit flatten_nested on the old definition only for a snapshot from the schema', () => {
    const settings = { flatten_nested: 0 }
    const local = plan({ oldDef: { ...OLD, settings } })
    expect(local.operations[0]?.sql).not.toContain('flatten_nested_version')

    const engine = "ReplicatedMergeTree('/clickhouse/tables/{shard}/{database}/{table}', '{replica}')"
    const { operations } = plan({ oldDef: { ...OLD, engine, settings }, newDef: { ...NEW, engine }, options: { cluster: 'c2' } })
    expect(operations[0]?.sql).toContain('AS flatten_nested_version')
    expect(operations[0]?.sql).toContain(explicitFlattenNestedGuard)
    expect(operations.find(op => op.key.endsWith('_snapshot'))?.sql).toContain('flatten_nested = 0')
  })

  test('uses the Nested message when the snapshot has Nested and the new definition sets flatten_nested', () => {
    const engine = 'ReplicatedMergeTree'
    const nested = [...columns, { name: 'n', type: 'Nested(x UInt64)' }]
    const { operations } = plan({
      oldDef: { ...OLD, engine, columns: nested },
      newDef: { ...NEW, engine, settings: { flatten_nested: 1 } },
      options: { cluster: 'c2' },
    })
    expect(operations[0]?.sql).toContain("throwIf(min(flatten_nested_version) = 0, 'app.events: the cutover of a table with Nested columns")
    expect(operations[0]?.sql).not.toContain(explicitFlattenNestedGuard)
  })

  test.each(flattenNestedKeys)('refuses explicit flatten_nested on either definition with Nested (%s = %d)', (key, value) => {
    const nested = [...columns, { name: 'n', type: 'Nested(x UInt64)' }]
    const settings = { [key]: value }
    for (const input of [{ oldDef: { ...OLD, columns: nested, settings } }, { newDef: { ...NEW, columns: nested, settings } }]) {
      if ('oldDef' in input && key !== 'flatten_nested') {
        expect(messages(() => plan(input))[0]).toContain('In the previous snapshot')
        continue
      }
      expect(messages(() => plan(input))).toEqual([
        'Cannot cut over app.events: settings.flatten_nested is set on a table with Nested columns: the cutover creates its tables with flatten_nested = 1.',
      ])
    }
  })

  test.each([
    'Nested /* comment */ (x UInt64)',
    '`Nested`(x UInt64)',
    '“Nested”(x UInt64) /* comment */\u0085',
  ])('recognizes %s and refuses it as a key', (type) => {
    const nested = [...columns, { name: 'n', type }]
    const input = { oldDef: { ...OLD, columns: nested }, newDef: { ...NEW, columns: nested } }
    const cutover = plan(input)
    expect(cutover.columns).toEqual(['id', 'user_id', 'payload', 'n.x'])
    expect(cutover.operations[0]?.sql).toContain('AS flatten_nested_version')
    expect(messages(() => plan({ ...input, key: ['n'] }))).toEqual([
      'Cannot cut over app.events: key column n is Nested; a key must be a column whose values identify a row.',
    ])
  })

  test('checks on every replica that the table stores {uuid} in its replication path when the snapshot is created AS it', () => {
    // AS copies the path the server stores, not the schema's.
    // chkit-py's test_cutover.py asserts the same.
    const engine = "ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')"
    const start = plan({ oldDef: { ...OLD, engine }, newDef: { ...NEW, engine }, options: { cluster: 'c2' } }).operations[0]?.sql ?? ''
    // Only the engine's first argument is the path: {uuid} in a key or a setting does not count.
    expect(start).toContain(
      "((SELECT count() FROM system.tables WHERE database = 'app' AND name = 'events') = 0 OR (SELECT any(NOT startsWith(engine, 'Replicated') OR position(extract(engine_full, '^Replicated\\\\w*MergeTree\\\\(\\\\s*\\'((?:[^\\'\\\\\\\\]|\\\\\\\\.)*)\\''), '{uuid}') > 0) FROM system.tables WHERE database = 'app' AND name = 'events')) AS uuid_path"
    )
    expect(start).toContain("throwIf(min(uuid_path) = 0, 'The replication path that app.events stores has no {uuid}")
    expect(start).toContain("FROM clusterAllReplicas('c2', view(")
  })

  // Statement 1's last SETTINGS clause, after `closing`: other settings may share it (#869).
  // A repeated setting keeps its last value, as ClickHouse does.
  const settingsMap = (clause: string) => Object.fromEntries(clause.split(', ').map((setting) => setting.split(' = ')))
  const outerSettings = (sql: string | undefined, closing: string) => {
    const clause = `${closing} SETTINGS `
    const at = sql?.lastIndexOf(clause) ?? -1
    return sql !== undefined && at >= 0 && sql.endsWith(';') ? settingsMap(sql.slice(at + clause.length, -1)) : {}
  }

  test('statement 1 uses strict read settings without a cluster', () => {
    expect(outerSettings(plan().operations[0]?.sql, ')')).toMatchObject(settingsMap(STRICT_READ_SETTINGS))
  })

  test('statement 1 uses strict read settings outside clusterAllReplicas', () => {
    const engine = 'ReplicatedMergeTree'
    const start = plan({ oldDef: { ...OLD, engine }, newDef: { ...NEW, engine }, options: { cluster: 'c2' } }).operations[0]?.sql
    expect(outerSettings(start, '))')).toMatchObject(settingsMap(STRICT_READ_SETTINGS))
  })

  test('checks the table stores the columns the schema stores, and computes the ALIAS and EPHEMERAL ones', () => {
    // The mirror, the copy and the verify skip an ALIAS column, so a stored one would lose its values.
    // chkit-py's test_cutover.py asserts the same.
    const kinds = [...columns, { name: 'label', type: 'String', defaultKind: 'ALIAS', default: { expression: 'payload' } }] as TableDefinition['columns']
    const start = plan({ oldDef: events({ columns: kinds }), newDef: events({ columns: kinds, primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] }) }).operations[0]?.sql ?? ''
    expect(start).toContain(
      "(SELECT countIf(has(['id', 'user_id', 'payload', 'label'], name) AND NOT has([('id', 1), ('user_id', 1), ('payload', 1), ('label', 0)], (name, toUInt8(default_kind NOT IN ('ALIAS', 'EPHEMERAL'))))) FROM system.columns WHERE database = 'app' AND table = 'events') AS column_kinds"
    )
    expect(start).toContain("throwIf(max(column_kinds) > 0, 'app.events stores a column that the schema declares ALIAS or EPHEMERAL")
  })

  test('checks on every replica that the table has no TTL when the snapshot is created AS it', () => {
    // AS keeps the table's TTLs. chkit-py's test_cutover.py asserts the same.
    const start = plan().operations[0]?.sql ?? ''
    expect(start).toContain("(SELECT any(NOT match(replaceRegexpAll(create_table_query, ")
    // Every identifier is quoted, so a column named TTL is not taken for one.
    expect(start).toContain(
      ", '\\\\bTTL\\\\b')) FROM system.tables WHERE database = 'app' AND name = 'events' SETTINGS show_create_query_identifier_quoting_rule = 'always')) AS no_ttl"
    )
    expect(start).toContain("throwIf(min(no_ttl) = 0, 'app.events has a TTL")
    const fromDefinition = plan({ oldDef: { ...OLD, engine: 'ReplicatedMergeTree' }, newDef: { ...NEW, engine: 'ReplicatedMergeTree' }, options: { cluster: 'c2' } }).operations[0]?.sql ?? ''
    expect(fromDefinition).not.toContain('no_ttl')
  })

  test('checks on every replica that ClickHouse is 24.9 or later for both snapshot paths', () => {
    const engine = 'ReplicatedMergeTree'
    const asTable = plan().operations[0]?.sql ?? ''
    const fromDefinition = plan({ oldDef: { ...OLD, engine }, newDef: { ...NEW, engine }, options: { cluster: 'c2' } }).operations[0]?.sql ?? ''
    const version = "toUInt32OrZero(splitByChar('.', version())[1]) * 100 + toUInt32OrZero(splitByChar('.', version())[2]) >= 2409 AS supported_version"
    const guard = "throwIf(min(supported_version) = 0, 'A cutover needs ClickHouse 24.9 or later on every replica: an older server cannot attach the table\\'s parts to the snapshot (ATTACH PARTITION ALL FROM). Nothing was created or copied.')"

    expect(asTable).toContain(`FROM (SELECT ${version},`)
    expect(fromDefinition).toContain(`FROM clusterAllReplicas('c2', view(SELECT ${version},`)
    for (const start of [asTable, fromDefinition]) {
      expect(start).toStartWith(`SELECT\n  ${guard},\n  throwIf(min(atomic) = 0,`)
    }
  })

  test('checks on every replica that the table stores the engine of the old definition, before it creates anything', () => {
    // AS copies the table's engine: a SummingMergeTree snapshot would merge rows away before the copy.
    // On ObsessionDB, engine is SharedMergeTree for every Shared engine; engine_full names it.
    // chkit-py's test_cutover.py asserts the same.
    for (const [engine, name] of [
      ['MergeTree', 'MergeTree'],
      ["ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')", 'ReplicatedMergeTree'],
    ]) {
      const start = plan({ oldDef: { ...OLD, engine }, newDef: { ...NEW, engine }, options: name === 'MergeTree' ? {} : { cluster: 'c2' } }).operations[0]?.sql ?? ''
      expect(start).toContain(
        `((SELECT count() FROM system.tables WHERE database = 'app' AND name = 'events') = 0 OR (SELECT any(extract(engine_full, '^\\\\w+') IN ('${name}', 'SharedMergeTree')) FROM system.tables WHERE database = 'app' AND name = 'events')) AS stored_engine`
      )
      expect(start).toContain(`throwIf(min(stored_engine) = 0, 'app.events does not use the engine the schema declares (${name}).`)
    }
  })

  test('checks a table whose snapshot comes from the old definition declares PRIMARY KEY, before ClickHouse 26.7', () => {
    // chkit-py's test_cutover.py asserts the same.
    const engine = 'ReplicatedMergeTree'
    const start = plan({ oldDef: { ...OLD, engine }, newDef: { ...NEW, engine }, options: { cluster: 'c2' } }).operations[0]?.sql ?? ''
    expect(start).toContain(
      "((SELECT count() FROM system.tables WHERE database = 'app' AND name = 'events') = 0 OR (SELECT any(position(engine_full, ' PRIMARY KEY ') > 0) FROM system.tables WHERE database = 'app' AND name = 'events') OR toUInt32OrZero(splitByChar('.', version())[1]) * 100 + toUInt32OrZero(splitByChar('.', version())[2]) >= 2607) AS declared_key"
    )
    expect(start).toContain(
      "throwIf(min(declared_key) = 0, 'app.events was created without PRIMARY KEY. Its replication path in the " +
        "schema has no {uuid}, so the cutover\\'s snapshot is created from the schema with PRIMARY KEY, and before " +
        "ClickHouse 26.7 the table\\'s parts do not attach to it. Nothing was created or copied. Recreate the table " +
        'with PRIMARY KEY, or cut it over by hand: see "When a cutover does not fit" at ' +
        "https://chkit.obsessiondb.com/cli/generate/#when-a-cutover-does-not-fit.')"
    )
    expect(start).not.toContain('uuid_path')
  })

  test('links the PRIMARY KEY guard to a heading in the generate reference', () => {
    const engine = 'ReplicatedMergeTree'
    const start = plan({ oldDef: { ...OLD, engine }, newDef: { ...NEW, engine }, options: { cluster: 'c2' } }).operations[0]?.sql ?? ''
    const [, title, anchor] = start.match(
      /throwIf\(min\(declared_key\) = 0, [^\n]+see "([^"]+)" at https:\/\/chkit\.obsessiondb\.com\/cli\/generate\/#([a-z-]+)\./
    ) ?? []
    const docs = readFileSync(resolve(import.meta.dir, '../../../apps/docs/src/content/docs/cli/generate.md'), 'utf8')
    const heading = docs.split(/\r?\n/).find((line) => line === `### ${title}`)
    expect(heading).toBe('### When a cutover does not fit')
    expect(heading?.slice(4).toLowerCase().replaceAll(' ', '-')).toBe(anchor)
  })

  test('mirrors the copied columns and copies only rows whose key the shadow lacks', () => {
    const ops = plan().operations
    expect(ops[2]?.sql).toBe(
      'CREATE MATERIALIZED VIEW IF NOT EXISTS app.events__cutover_20261024120000_mirror TO app.events__cutover_20261024120000 AS\nSELECT `id`, `user_id`, `payload` FROM app.events;'
    )
    expect(ops[2]?.warning).toContain('No INSERT may reuse a key (id)')
    expect(ops[3]?.sql).toBe("SELECT query_id FROM system.processes WHERE query_kind IN ('Insert', 'AsyncInsertFlush');")
    expect(ops[5]?.sql).toBe('ALTER TABLE app.events__cutover_20261024120000_snapshot ATTACH PARTITION ALL FROM app.events;')
    expect(ops[5]?.beforeRetry).toBe('TRUNCATE TABLE IF EXISTS app.events__cutover_20261024120000_snapshot SYNC')
    expect(ops[7]?.sql).toBe(
      [
        'INSERT INTO app.events__cutover_20261024120000 (`id`, `user_id`, `payload`)',
        'SELECT `id`, `user_id`, `payload` FROM app.events__cutover_20261024120000_snapshot',
        'WHERE (`id`) NOT IN (SELECT `id` FROM app.events__cutover_20261024120000)',
        'SETTINGS insert_deduplicate = 0, select_sequential_consistency = 1;',
      ].join('\n')
    )
  })

  test('verifies per key that the shadow holds exactly the snapshot rows', () => {
    const hash = 'cityHash64(tuple(`id`, `user_id`, `payload`))'
    for (const [copy, cluster] of [['migration', undefined], ['backfill', undefined], ['migration', 'c2']] as const) {
      const engine = cluster ? 'ReplicatedMergeTree' : 'MergeTree'
      const cutover = plan({ oldDef: { ...OLD, engine }, newDef: { ...NEW, engine }, options: { copy, cluster } })
      const verify = cutover.operations.find((op) => op.type === 'cutover_verify')?.sql ?? ''
      expect(verify).toContain(`toUInt8(1) AS src, ${hash} AS h FROM app.${cutover.names.snapshot} UNION ALL`)
      expect(verify).toContain(`toUInt8(0) AS src, ${hash} AS h FROM app.${cutover.names.shadow})`)
      expect(verify).toContain('GROUP BY `id` HAVING snapshot_rows > 0 AND (snapshot_rows != shadow_rows OR snapshot_hash != shadow_hash)')
      expect(verify).toContain(copy === 'migration' ? 'The table was not swapped.' : 'chkit plugin backfill plan --cutover app.events')
    }
  })

  test('hashes Nullable columns and aggregate states as RowBinary, ignoring the byte order of hash-table states', () => {
    // #868: the tuple hash fails for NULLs on ClickHouse 24.9-25.2 and for aggregate states on 24.9-25.10.
    const mixed = [
      { name: 'id', type: 'UInt64' },
      { name: 'price', type: 'Decimal64(2)', nullable: true },
      { name: 'tags', type: 'Array(/* a comment */ `Nullable`(String))' },
      { name: 'label', type: 'LowCardinality("Nullable"(String))' },
      { name: 'state', type: 'AggregateFunction(argMax, LowCardinality(String), DateTime)' },
      { name: 'j', type: 'JSON' },
      { name: 'named', type: 'Tuple(`Nullable` UInt8)' },
      { name: 'mixed', type: 'Tuple(a Nullable(UInt8), b JSON)' },
      { name: 'lower_json', type: 'Tuple(a Nullable(UInt8), b json)' },
      { name: 'escaped', type: 'Tuple(a Nullable(UInt8), b `\\x4aSON`(x Float64))' },
      { name: 'label_s', type: "Nullable(Enum8('jſon' = 1))" },
      { name: 'n', type: 'Nested(x Nullable(UInt8), y UInt8)' },
      { name: 'fields', type: 'Tuple(object_id UInt8, json Nullable(UInt8))' },
      { name: 'curly', type: 'Tuple(a Nullable(UInt8), b “JSON”)' },
      { name: 'total', type: 'AggregateFunction(sumIf, UInt64, UInt8)' },
      { name: 'users', type: 'AggregateFunction(uniq, UInt64)' },
      { name: 'counts', type: 'AggregateFunction(1, `sumMap`, Map(String, UInt64))' },
      { name: 'median', type: 'AggregateFunction(medianExactWeighted, UInt64, UInt64)' },
      { name: 'cramers', type: 'AggregateFunction(cramersV, UInt8, UInt8)' },
      { name: 'upper', type: 'AggregateFunction(SUM, UInt64)' },
      { name: 'nested_state', type: 'Tuple(String, AggregateFunction(uniq, UInt64))' },
      { name: 'up_to', type: 'AggregateFunction(uniqUpTo(2), UInt16)' },
      { name: 'json_modifier', type: 'JSON NOT NULL' },
    ]
    const unordered = (column: string) => `toTypeName(${column}), arraySum(x -> cityHash64(x), splitByString('', formatRow('RowBinary', ${column})))`
    const oldDef = events({ columns: mixed })
    const newDef = events({ columns: mixed, orderBy: ['id', 'named'] })
    const cutover = plan({ oldDef, newDef })
    const verify = cutover.operations.find((op) => op.type === 'cutover_verify')?.sql ?? ''
    const hash = "cityHash64(tuple(`id`, toTypeName(`price`), formatRow('RowBinary', `price`), toTypeName(`tags`), formatRow('RowBinary', `tags`), " +
      "toTypeName(`label`), formatRow('RowBinary', `label`), toTypeName(`state`), formatRow('RowBinary', `state`), `j`, `named`, `mixed`, " +
      "`lower_json`, `escaped`, toTypeName(`label_s`), formatRow('RowBinary', `label_s`), toTypeName(`n.x`), formatRow('RowBinary', `n.x`), `n.y`, " +
      "toTypeName(`fields`), formatRow('RowBinary', `fields`), `curly`, toTypeName(`total`), formatRow('RowBinary', `total`), " +
      `${unordered('`users`')}, ${unordered('`counts`')}, ${unordered('`median`')}, ${unordered('`cramers`')}, ${['`upper`', '`nested_state`', '`up_to`'].map((column) => `toTypeName(${column}), formatRow('RowBinary', ${column})`).join(', ')}, \`json_modifier\`))`
    expect(verify).toContain(`toUInt8(1) AS src, ${hash} AS h FROM app.${cutover.names.snapshot} UNION ALL`)
    expect(verify).toContain(`toUInt8(0) AS src, ${hash} AS h FROM app.${cutover.names.shadow})`)
  })

  test('cuts over a change of read-only settings only, telling the tables apart by them (#511)', () => {
    const newDef = events({ settings: { index_granularity: 4096 } })
    const ops = plan({ newDef }).operations
    const guard = ops.find((op) => op.type === 'exchange_tables')?.beforeRetry ?? ''
    expect(guard).toContain("if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192',")
    expect(ops.find((op) => op.type === 'create_table')?.sql).toContain('SETTINGS index_granularity = 4096;')
    const minmax = plan({ newDef: events({ settings: { add_minmax_index_for_numeric_columns: 1 } }) }).operations
    expect(minmax.find((op) => op.type === 'exchange_tables')?.beforeRetry).toContain('add_minmax_index_for_numeric_columns = ([^,]*)')
  })

  test('cuts over a key on a column named `a,b` to a key on columns a and b, as the planner reads it', () => {
    // chkit-py's test_cutover.py asserts the same.
    const named = [{ name: 'a,b', type: 'UInt64' }, { name: 'a', type: 'UInt64' }, { name: 'b', type: 'UInt64' }] as TableDefinition['columns']
    const oldDef = events({ columns: named, primaryKey: ['a,b'], orderBy: ['a,b'] })
    const newDef = events({ columns: named, primaryKey: ['a', 'b'], orderBy: ['a', 'b'] })
    const ops = plan({ oldDef, newDef, key: ['a'] }).operations
    expect(ops.find((op) => op.type === 'create_table')?.sql).toContain('PRIMARY KEY (`a`, `b`)')
    expect(ops.some((op) => op.type === 'exchange_tables')).toBe(true)
  })

  test('compares a numeric read-only setting by value, as ClickHouse may store 1e6 as 1000000. (#511)', () => {
    const guard = plan({ newDef: events({ settings: { index_granularity_bytes: 1e6 } }) }).operations.find((op) => op.type === 'exchange_tables')?.beforeRetry ?? ''
    expect(guard).toContain("multiIf(lower(extract(engine_full, '(?:SETTINGS |, )index_granularity_bytes = ([^,]*)')) = 'true', '1', lower(extract(engine_full, '(?:SETTINGS |, )index_granularity_bytes = ([^,]*)')) = 'false', '0', ifNull(toString(toFloat64OrNull(extract(engine_full, '(?:SETTINGS |, )index_granularity_bytes = ([^,]*)'))), extract(engine_full, '(?:SETTINGS |, )index_granularity_bytes = ([^,]*)')))")
  })

  test('checks the old table stores the read-only settings it expects before it creates anything (#466)', () => {
    const start = plan().operations[0]
    expect(start?.type).toBe('cutover_validate')
    expect(start?.sql).toContain(
      "((SELECT count() FROM system.tables WHERE database = 'app' AND name = 'events') = 0 OR (SELECT any(tuple(multiIf(lower(if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)'))) = 'true', '1', lower(if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)'))) = 'false', '0', ifNull(toString(toFloat64OrNull(if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)')))), if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)')))))) FROM system.tables WHERE database = 'app' AND name = 'events') = tuple(multiIf(lower('8192') = 'true', '1', lower('8192') = 'false', '0', ifNull(toString(toFloat64OrNull('8192')), '8192')))) AS settings"
    )
    expect(start?.sql).toContain("throwIf(min(settings) = 0, 'app.events does not store the read-only settings this migration expects (index_granularity = 8192)")
    expect(start?.sql).toContain('Nothing was created or copied.')

    // A setting only the new table declares is expected absent from the old one.
    const minmax = plan({ newDef: events({ settings: { add_minmax_index_for_numeric_columns: true } }) }).operations[0]?.sql ?? ''
    expect(minmax).toContain("= tuple(multiIf(lower('') = 'true', '1', lower('') = 'false', '0', ifNull(toString(toFloat64OrNull('')), '')), multiIf(lower('8192') = 'true', '1', lower('8192') = 'false', '0', ifNull(toString(toFloat64OrNull('8192')), '8192')))) AS settings")
    expect(minmax).toContain('(add_minmax_index_for_numeric_columns unset, index_granularity = 8192)')
  })

  test('takes a missing index_granularity as the configured server default', () => {
    const ops = plan({ options: { indexGranularity: 4096 } }).operations
    expect(ops[0]?.sql).toContain("= tuple(multiIf(lower('4096') = 'true', '1', lower('4096') = 'false', '0', ifNull(toString(toFloat64OrNull('4096')), '4096')))) AS settings")
    expect(ops[0]?.sql).toContain("if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '4096',")
    expect(ops.find((op) => op.type === 'exchange_tables')?.beforeRetry).toContain("= '', '4096',")
  })

  test('guards the exchange on every attempt, so a replay never swaps the tables back', () => {
    const ops = plan().operations
    const exchange = ops[10]
    expect(exchange?.sql).toBe('EXCHANGE TABLES app.events AND app.events__cutover_20261024120000;')
    expect(exchange?.beforeRetry).toBeDefined()
    expect(`${exchange?.beforeRetry};`).toBe(ops[9]?.sql)
    expect(exchange?.beforeRetry).toContain(
      "(SELECT any(tuple(engine, sorting_key, primary_key, partition_key, tuple(multiIf(lower(if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)'))) = 'true', '1', lower(if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)'))) = 'false', '0', ifNull(toString(toFloat64OrNull(if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)')))), if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)'))))))) FROM system.tables WHERE database = 'app' AND name = 'events') = (SELECT any(tuple(engine, sorting_key, primary_key, partition_key, tuple(multiIf(lower(if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)'))) = 'true', '1', lower(if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)'))) = 'false', '0', ifNull(toString(toFloat64OrNull(if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)')))), if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)'))))))) FROM system.tables WHERE database = 'app' AND name = 'events__cutover_20261024120000_snapshot')"
    )
    expect(exchange?.beforeRetry).not.toContain('\n')
  })

  // An INSERT that resolved the table before the swap and the mirror's target
  // after it wrote its rows to the old table only: they are attached to the
  // new table, which does not run its materialized views again.
  test('reconciles rows the swap left in the old table through a staging table', () => {
    const ops = plan().operations
    const sqlOf = (type: string) => ops.find((op) => op.type === type)
    const missing = (copies: string) =>
      `WHERE (\`id\`) IN (SELECT \`id\` FROM (SELECT \`id\`, toUInt8(1) AS old FROM app.events__cutover_20261024120000 UNION ALL SELECT \`id\`, toUInt8(0) AS old FROM app.events) GROUP BY \`id\` HAVING min(old) = 1 AND sum(old) ${copies})`
    // Rows the old table holds once never ran the views: INSERT them.
    expect(ops.find((op) => op.key === 'table:app.events:cutover:reconcile_unmirrored')?.sql).toBe(
      [
        'INSERT INTO app.events (`id`, `user_id`, `payload`)',
        'SELECT `id`, `user_id`, `payload` FROM app.events__cutover_20261024120000',
        missing('= 1'),
        'LIMIT 1 BY `id`',
        'SETTINGS insert_deduplicate = 0, select_sequential_consistency = 1;',
      ].join('\n')
    )
    // Rows it holds twice did: attach them through the staging table.
    const staged = ops.find((op) => op.key === 'table:app.events:cutover:reconcile')
    expect(staged?.sql).toBe(
      [
        'INSERT INTO app.events__cutover_20261024120000_reconcile (`id`, `user_id`, `payload`)',
        'SELECT `id`, `user_id`, `payload` FROM app.events__cutover_20261024120000',
        missing('> 1'),
        'LIMIT 1 BY `id`',
        'SETTINGS insert_deduplicate = 0, select_sequential_consistency = 1;',
      ].join('\n')
    )
    expect(staged?.beforeRetry).toBe('TRUNCATE TABLE IF EXISTS app.events__cutover_20261024120000_reconcile SYNC')
    expect(sqlOf('cutover_attach')?.sql).toBe('ALTER TABLE app.events ATTACH PARTITION ALL FROM app.events__cutover_20261024120000_reconcile;')
    expect(sqlOf('cutover_attach')?.beforeRetry).toContain('the ATTACH may already have run')
  })

  test('keeps the old table as <table>_previous and records it as retained', () => {
    const cutover = plan()
    expect(cutover.operations[20]?.sql).toBe(
      'RENAME TABLE IF EXISTS app.events__cutover_20261024120000 TO app.events_previous;'
    )
    expect(cutover.retained).toMatchObject({ name: 'events_previous', orderBy: ['id'], retainedBy: { cutover: 'app.events' } })
  })

  test('drops the old table as a destructive, guarded step with --cutover-old drop', () => {
    const cutover = plan({ options: { oldTable: 'drop' } })
    const drop = cutover.operations.find((op) => op.type === 'drop_table' && op.key === 'table:app.events__cutover_20261024120000')
    expect(cutover.retained).toBeUndefined()
    expect(cutover.operations.some((op) => op.type === 'alter_table_rename_table')).toBe(false)
    expect(drop?.type).toBe('drop_table')
    expect(drop?.risk).toBe('danger')
    expect(drop?.sql).toBe('DROP TABLE IF EXISTS app.events__cutover_20261024120000 SYNC;')
    expect(drop?.beforeRetry).toContain('is not the pre-cutover table on every replica')
  })

  test('leaves the copy to the backfill plugin with --cutover-copy backfill', () => {
    const ops = plan({ options: { copy: 'backfill' } }).operations
    expect(ops.some((op) => op.type === 'cutover_copy')).toBe(false)
    const verify = ops.find((op) => op.type === 'cutover_verify')
    expect(verify?.sql).toContain('chkit plugin backfill plan --cutover app.events (then run the plan)')
  })

  test('copies only columns stored in the old table and insertable in the new one', () => {
    const oldDef = events({
      columns: [...columns, { name: 'dropped', type: 'String' }, { name: 'day', type: 'Date', defaultKind: 'MATERIALIZED', default: 'fn:today()' }],
    })
    const newDef = events({
      primaryKey: ['user_id', 'id'],
      orderBy: ['user_id', 'id'],
      columns: [...columns, { name: 'day', type: 'Date' }, { name: 'added', type: 'String', default: 'x' }],
    })
    expect(plan({ oldDef, newDef }).columns).toEqual(['id', 'user_id', 'payload', 'day'])
  })

  test('runs every data step on each shard and syncs replicas with clickhouse.cluster', () => {
    const replicated = (def: TableDefinition) => ({ ...def, engine: 'ReplicatedMergeTree' })
    const cutover = plan({ oldDef: replicated(OLD), newDef: replicated(NEW), options: { cluster: 'c2' } })
    const ops = applyOnClusterToPlan(
      { operations: cutover.operations, riskSummary: { safe: 0, caution: 0, danger: 0 }, renameSuggestions: [] },
      'c2'
    ).operations
    const sqlOf = (type: string) => ops.filter((op) => op.type === type).map((op) => op.sql)
    expect(sqlOf('cutover_copy')[0]).toBe(
      [
        "INSERT INTO FUNCTION cluster('c2', 'app', 'events__cutover_20261024120000') (`id`, `user_id`, `payload`)",
        "SELECT `id`, `user_id`, `payload` FROM cluster('c2', 'app', 'events__cutover_20261024120000_snapshot')",
        'WHERE (`id`) NOT IN (SELECT `id` FROM app.events__cutover_20261024120000)',
        'SETTINGS parallel_distributed_insert_select = 2, insert_deduplicate = 0;',
      ].join('\n')
    )
    expect(sqlOf('cutover_sync_replicas')).toEqual([
      "SYSTEM SYNC REPLICA ON CLUSTER 'c2' app.events__cutover_20261024120000_snapshot LIGHTWEIGHT;",
      "SYSTEM SYNC REPLICA ON CLUSTER 'c2' app.events__cutover_20261024120000 LIGHTWEIGHT;",
      "SYSTEM SYNC REPLICA ON CLUSTER 'c2' app.events__cutover_20261024120000_snapshot LIGHTWEIGHT;",
      "SYSTEM SYNC REPLICA ON CLUSTER 'c2' app.events__cutover_20261024120000 LIGHTWEIGHT;",
      "SYSTEM SYNC REPLICA ON CLUSTER 'c2' app.events__cutover_20261024120000 LIGHTWEIGHT;",
      "SYSTEM SYNC REPLICA ON CLUSTER 'c2' app.events LIGHTWEIGHT;",
    ])
    expect(sqlOf('cutover_reconcile')[0]).toContain("INSERT INTO FUNCTION cluster('c2', 'app', 'events') (")
    expect(sqlOf('cutover_reconcile')[1]).toContain("INSERT INTO FUNCTION cluster('c2', 'app', 'events__cutover_20261024120000_reconcile')")
    expect(sqlOf('cutover_attach')[0]).toBe(
      "ALTER TABLE app.events ON CLUSTER 'c2' ATTACH PARTITION ALL FROM app.events__cutover_20261024120000_reconcile;"
    )
    expect(sqlOf('cutover_verify')[0]).toStartWith("SELECT throwIf(sum(bad) > 0, ")
    expect(sqlOf('cutover_verify')[0]).toContain("FROM cluster('c2', view(SELECT count() AS bad")
    expect(sqlOf('exchange_tables')[0]).toBe("EXCHANGE TABLES app.events AND app.events__cutover_20261024120000 ON CLUSTER 'c2';")
    expect(sqlOf('cutover_validate')[1]).toContain("FROM clusterAllReplicas('c2', view(SELECT toUInt8(")
    const snapshot = ops.find((op) => op.type === 'cutover_snapshot')
    expect(snapshot?.sql).toBe(
      "ALTER TABLE app.events__cutover_20261024120000_snapshot ON CLUSTER 'c2' ATTACH PARTITION ALL FROM app.events;"
    )
    expect(snapshot?.beforeRetry).toBe(
      "TRUNCATE TABLE IF EXISTS app.events__cutover_20261024120000_snapshot ON CLUSTER 'c2' SYNC"
    )
  })
})

describe('planCutover refuses changes it cannot cut over safely', () => {
  test('engines whose merges collapse rows', () => {
    const newDef = events({ engine: 'ReplacingMergeTree', primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] })
    expect(messages(() => plan({ newDef }))).toEqual([
      expect.stringContaining('engine ReplacingMergeTree() is not supported'),
    ])
  })

  test('a key that is missing, Nullable or not copied', () => {
    expect(messages(() => plan({ key: ['nope'] }))).toEqual([expect.stringContaining('key column nope does not exist')])
    const nullable = [{ name: 'id', type: 'UInt64', nullable: true }, columns[1], columns[2]] as TableDefinition['columns']
    expect(
      messages(() =>
        plan({ oldDef: events({ columns: nullable }), newDef: events({ columns: nullable, primaryKey: ['user_id'], orderBy: ['user_id'] }) })
      )
    ).toEqual([expect.stringContaining('key column id is Nullable')])
    for (const type of [
      'Nullable(UInt64)',
      'LowCardinality(Nullable(String))',
      ' LowCardinality ( Nullable (String))',
      // ClickHouse skips comments and reads quoted type names (#699).
      'LowCardinality(/* c */ Nullable(String))',
      '`LowCardinality`(Nullable(String))',
      '`Nullable`(UInt64)',
      '"Nullable" /* c */ (UInt64)',
      '-- c\nLowCardinality(`Nullable`(String))',
      // ClickHouse reads Unicode whitespace and “…” quotes too.
      'Nullable\u00a0(UInt64)',
      'LowCardinality(\u3000Nullable(String))',
      '\u201cNullable\u201d(UInt64)',
      'LowCardinality(\u201cNullable\u201d (String))',
      'Nullable\u0085\u180e(UInt64)',
      '\u200bNullable\u200c(UInt64)',
      'LowCardinality(\u200dNullable\u2060(String))',
    ]) {
      const inline = [{ name: 'id', type }, columns[1], columns[2]] as TableDefinition['columns']
      expect(
        messages(() =>
          plan({ oldDef: events({ columns: inline }), newDef: events({ columns: inline, primaryKey: ['user_id'], orderBy: ['user_id'] }) })
        )
      ).toEqual([expect.stringContaining('key column id is Nullable')])
    }
  })

  test('a column type change, which belongs in a separate migration', () => {
    const newDef = events({
      primaryKey: ['user_id', 'id'],
      orderBy: ['user_id', 'id'],
      columns: [columns[0], columns[1], { name: 'payload', type: 'LowCardinality(String)' }] as TableDefinition['columns'],
    })
    expect(messages(() => plan({ newDef }))).toEqual([expect.stringContaining('column payload changes type')])
  })

  test('a change of the engine arguments only', () => {
    const oldDef = events({ engine: "ReplicatedMergeTree('/t/{uuid}', '{replica}')" })
    const newDef = events({ engine: "ReplicatedMergeTree('/t2/{uuid}', '{replica}')" })
    expect(messages(() => plan({ oldDef, newDef, options: { cluster: 'c2' } }))).toEqual([expect.stringContaining('only the engine arguments change')])
  })

  test('an equivalent partition literal cannot distinguish cutover layouts', () => {
    const oldDef = events({ partitionBy: "payload = '\\x09'" })
    const newDef = events({ partitionBy: "payload = '\\t'" })
    expect(messages(() => plan({ oldDef, newDef }))).toEqual([expect.stringContaining('only the engine arguments change')])
  })

  test('keys that differ only in spelling, as the planner compares them', () => {
    // chkit-py's test_cutover.py asserts the same.
    const oldDef = events({ engine: "ReplicatedMergeTree('/t/{uuid}', '{replica}')", primaryKey: ['user_id', 'id'], orderBy: ['user_id', 'id'] })
    const newDef = events({ engine: "ReplicatedMergeTree('/t2/{uuid}', '{replica}')", primaryKey: ['`user_id`,  id'], orderBy: ['"user_id"', 'id'] })
    expect(messages(() => plan({ oldDef, newDef, options: { cluster: 'c2' } }))).toEqual([expect.stringContaining('only the engine arguments change')])
  })

  test('a replication path without {table} or {uuid}, where the shadow would collide', () => {
    const replicated = (def: TableDefinition) => ({ ...def, engine: "ReplicatedMergeTree('/clickhouse/tables/{shard}/app/events', '{replica}')" })
    expect(messages(() => plan({ oldDef: replicated(OLD), newDef: replicated(NEW), options: { cluster: 'c2' } }))).toEqual([
      expect.stringContaining('names no {table} or {uuid} macro'),
      expect.stringContaining('names no {table} or {uuid} macro'),
    ])
  })

  test('plain MergeTree on a cluster, and the backfill copy on a cluster', () => {
    expect(messages(() => plan({ options: { cluster: 'c2', copy: 'backfill' } }))).toEqual([
      expect.stringContaining('engine MergeTree() with clickhouse.cluster'),
      expect.stringContaining('engine MergeTree() with clickhouse.cluster'),
      expect.stringContaining('--cutover-copy backfill is not supported with clickhouse.cluster'),
    ])
  })

  test('a Replicated table without clickhouse.cluster, whose shadow would exist on one replica', () => {
    const replicated = (def: TableDefinition) => ({ ...def, engine: "ReplicatedMergeTree('/clickhouse/tables/{uuid}', '{replica}')" })
    expect(messages(() => plan({ oldDef: replicated(OLD), newDef: replicated(NEW) }))).toEqual([
      expect.stringContaining('without clickhouse.cluster: the shadow table would exist on one replica only'),
      expect.stringContaining('without clickhouse.cluster: the shadow table would exist on one replica only'),
    ])
  })

  test('a TTL, which deletes rows at different times in the old and the new table', () => {
    const ttl = 'toDateTime(id) + INTERVAL 1 DAY'
    expect(messages(() => plan({ newDef: { ...NEW, ttl } }))).toEqual([expect.stringContaining(`TTL ${ttl} deletes rows in the background`)])
    expect(messages(() => plan({ oldDef: { ...OLD, ttl } }))).toEqual([expect.stringContaining(`TTL ${ttl} deletes rows in the background`)])
  })

  test('a column TTL, which resets values at different times in the old and the new table', () => {
    const expiring = (def: TableDefinition) => ({
      ...def, columns: def.columns.map((column) => column.name === 'payload' ? { ...column, ttl: 'toDateTime(id)' } : column),
    })
    const refusal = [expect.stringContaining('the TTL of column payload resets values in the background')]
    expect(messages(() => plan({ newDef: expiring(NEW) }))).toEqual(refusal)
    expect(messages(() => plan({ oldDef: expiring(OLD) }))).toEqual(refusal)
  })

  test('a rename of the table or of a column, which the copy would not follow', () => {
    expect(messages(() => plan({ newDef: { ...NEW, renamedFrom: { name: 'old_events' } } }))).toEqual([
      expect.stringContaining('the table is also renamed'),
    ])
    const renamed = [columns[0], columns[1], { name: 'body', type: 'String', renamedFrom: 'payload' }] as TableDefinition['columns']
    expect(messages(() => plan({ newDef: { ...NEW, columns: renamed } }))).toEqual([
      expect.stringContaining('column payload is renamed to body: the copy matches columns by name'),
    ])
  })

  test('cutover accepts the same CHECK spellings as the planner and rejects changed checks', () => {
    const withCheck = (def: TableDefinition, check: string) => ({ ...def, constraints: [{ name: 'ck', check }] })
    for (const [before, equivalent, changed] of [
      ['id>0', 'id > 0', 'id > 1'],
      ["payload='A'", "payload = '\\x41'", "payload = 'B'"],
    ] as const) {
      const oldDef = withCheck(OLD, before)
      expect(plan({ oldDef, newDef: withCheck(NEW, equivalent) }).operations.length).toBeGreaterThan(0)
      expect(messages(() => plan({ oldDef, newDef: withCheck(NEW, changed) })))
        .toEqual([expect.stringContaining('CHECK constraint ck is new')])
    }
  })

  test('a new CHECK constraint, which would fail the writers through the mirror', () => {
    const check = { name: 'positive', check: 'user_id > 0' }
    expect(messages(() => plan({ newDef: { ...NEW, constraints: [check] } }))).toEqual([
      expect.stringContaining('CHECK constraint positive is new'),
    ])
    // Unchanged CHECK constraints and ASSUME constraints are fine.
    expect(plan({ oldDef: { ...OLD, constraints: [check] }, newDef: { ...NEW, constraints: [check] } }).operations.length).toBeGreaterThan(0)
    expect(plan({ newDef: { ...NEW, constraints: [{ name: 'hint', assume: 'user_id > 0' }] } }).operations.length).toBeGreaterThan(0)
  })

  test('a Buffer table, and a streaming source behind an intermediate table', () => {
    const buffer = table({
      database: 'app',
      name: 'events_buffer',
      engine: "Buffer('app', 'events', 16, 10, 100, 10000, 1000000, 10000000, 100000000)",
      columns,
    } as never)
    const queue = table({
      database: 'app',
      name: 'events_queue',
      engine: "Kafka('broker:9092', 'events', 'g', 'JSONEachRow')",
      columns,
    } as never)
    const landing = table({ database: 'app', name: 'events_landing', engine: 'Null', columns } as never)
    const toLanding = materializedView({
      database: 'app',
      name: 'queue_to_landing',
      to: { database: 'app', name: 'events_landing' },
      as: 'SELECT id, user_id, payload FROM app.events_queue',
    })
    const toEvents = materializedView({
      database: 'app',
      name: 'landing_to_events',
      to: { database: 'app', name: 'events' },
      as: 'SELECT id, user_id, payload FROM app.events_landing',
    })
    expect(messages(() => plan({ definitions: [NEW, buffer, queue, landing, toLanding, toEvents] }))).toEqual([
      expect.stringContaining('Buffer table app.events_buffer flushes into app.events'),
      expect.stringContaining('materialized view app.landing_to_events feeds app.events from the app.events_queue (Kafka) table'),
    ])
  })

  test('a Buffer engine is matched by its arguments, quoted or not, without a slow regex', () => {
    const buffer = (engine: string) => table({ database: 'app', name: 'events_buffer', engine, columns } as never)
    const refused = (engine: string) => messages(() => plan({ definitions: [NEW, buffer(engine)] })).length
    expect(refused("Buffer(`app`, \"events\", 16, 10, 100, 10000, 1000000, 10000000, 100000000)")).toBe(1)
    // Arguments trim JavaScript whitespace; chkit-py's test_cutover.py asserts the same (#580).
    expect(refused('Buffer(\ufeffapp\ufeff, \ufeffevents, 16, 10, 100, 10000, 1000000, 10000000, 100000000)')).toBe(1)
    expect(() => plan({ definitions: [NEW, buffer('Buffer(app\x85, events, 16, 10, 100, 10000, 1000000, 10000000, 100000000)')] })).not.toThrow()
    expect(() => plan({ definitions: [NEW, buffer("Buffer('app', 'other', 16, 10, 100, 10000, 1000000, 10000000, 100000000)")] })).not.toThrow()
    const started = Date.now()
    expect(() => plan({ definitions: [NEW, buffer(`Buffer(${'\t'.repeat(50_000)}`)] })).not.toThrow()
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  test('writers the insert barrier cannot see, and a taken <table>_previous name', () => {
    const queue = table({
      database: 'app',
      name: 'events_queue',
      engine: "Kafka('broker:9092', 'events', 'g', 'JSONEachRow')",
      columns,
    } as never)
    const consumer = materializedView({
      database: 'app',
      name: 'events_consumer',
      to: { database: 'app', name: 'events' },
      as: 'SELECT id, user_id, payload FROM app.events_queue',
    })
    const refresher = materializedView({
      database: 'app',
      name: 'events_refresh',
      to: { database: 'app', name: 'events' },
      as: 'SELECT 1 AS id',
      refresh: { every: '1 HOUR', append: true },
    })
    const previous = events({ name: 'events_previous' })
    expect(messages(() => plan({ definitions: [NEW, queue, consumer, refresher, previous] }))).toEqual([
      expect.stringContaining('materialized view app.events_consumer feeds app.events from the app.events_queue (Kafka) table'),
      expect.stringContaining('refreshable materialized view app.events_refresh writes into app.events'),
      expect.stringContaining('app.events_previous already exists in the schema'),
    ])
    // The drop mode does not keep the old table under that name.
    expect(messages(() => plan({ definitions: [NEW, queue, consumer, previous], options: { oldTable: 'drop' } }))).toHaveLength(1)
  })
})
