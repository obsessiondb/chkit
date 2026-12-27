import { describe, expect, test } from 'bun:test'

import type { ClickHouseExecutor } from '@chkit/clickhouse'

import { diffNamedShapeMaps, diffSettings } from '../commands/drift/diff.js'
import { loadTypeResolver } from '../commands/drift/type-families.js'
import { buildDriftPayload } from '../commands/drift/payload.js'

import {
  type ColumnDefinition,
  type DictionaryDefinition,
  type SkipIndexDefinition,
  type Snapshot,
  type TableConstraintDefinition,
  type TableInput,
  createSnapshot,
  database,
  dictionary,
  materializedView,
  parseCodec,
  table,
  view,
} from '@chkit/core'

import {
  collectTableSqlFragments,
  collectDictionarySqlQueries,
  collectViewSqlQueries,
  compareDictionaryShape,
  compareObjectComments,
  compareSchemaObjects,
  compareTableShape,
  compareViewShape,
  type SqlCanonicalizer,
  summarizeDriftReasons,
} from '../commands/drift/compare.js'

test('ambiguous keys warn without hiding other differences or exposing expressions', async () => {
  const schema = ['a', 'b'].map(name => table({
    name, database: 'app', engine: 'MergeTree',
    columns: [{ name: 'id', type: 'UInt64' }, { name: 'true', type: 'UInt8' }],
    orderBy: ['id'], partitionBy: "cityHash64('private', `true`, true)",
  }))
  const live = schema.map(({ database, name, engine, columns }) => ({
    database, name, engine, columns, orderBy: 'id', settings: {}, indexes: [], projections: [],
    partitionBy: "cityHash64('private', true, true)", ambiguousKeys: ['partitionBy'],
  }))
  const db = {
    listSchemaObjects: async () => schema,
    listTableDetails: async () => live,
    query: async () => [],
  } as unknown as ClickHouseExecutor
  const drift = () => buildDriftPayload({}, '/tmp/meta', createSnapshot(schema), undefined, db)
  const before = await drift()
  expect(before.drifted).toBe(true)
  expect(before.tableDrift).toEqual([])
  expect(before.warning).toContain('app.a.partitionBy, app.b.partitionBy')
  expect(before.warning).not.toContain('private')
  for (const item of live) item.columns = [...item.columns, { name: 'more', type: 'UInt8' }]
  expect((await drift()).tableDrift.map(item => item.extraColumns)).toEqual([['more'], ['more']])
})

test('one bounded warning names owners of unreadable SQL without revealing queries', async () => {
  const names = ['good', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth']
  const objects = names.map((name) => ({ database: 'app', name, kind: 'view' }))
  const schema = objects.map(({ name }) => view({
    database: 'app', name, as: name === 'good' ? 'SELECT 1' : "SELECT 'private' AS `a\\xFF`",
  }))
  let batches = 0
  const db = {
    listSchemaObjects: async () => objects,
    query: async (sql: string) => {
      if (sql.includes('FROM system.tables')) {
        return objects.map((object) => ({ ...object, engine: 'View', query: [1, 'SELECT 1'], ddl: [1, ''] }))
      }
      if (!sql.includes('formatQuerySingleLineOrNull')) return []
      batches++
      return [{ formatted: [[1, 'SELECT 1'], [0, '6061FF60']] }]
    },
  } as unknown as ClickHouseExecutor
  const result = await buildDriftPayload({}, '/tmp/meta', createSnapshot(schema), undefined, db)
  expect(batches).toBe(1)
  expect(result.drifted).toBe(true)
  expect(result.warning).toBe('Cannot compare app.first, app.second, app.third, app.fourth, app.fifth and 1 more: invalid UTF-8 outside a single-quoted literal.')
  expect(JSON.stringify(result)).not.toContain('private')
})

test('strict drift checks database engines without enumerating mirrored tables', async () => {
  const engines = [
    'MySQL', 'PostgreSQL', 'MaterializedMySQL', 'MaterializedPostgreSQL',
    'SQLite', 'Dictionary', 'Cluster', 'Remote', 'RemoteSecure',
    'Backup', 'Overlay', 'Filesystem', 'HDFS', 'S3', 'URL', 'DataLakeCatalog',
  ]
  const remote = engines.map((engine) => database({ name: engine.toLowerCase(), engine }))
  const local = { name: 'local', engine: 'Atomic' }
  const catalog: string[][] = []
  const db = {
    query: async (sql: string) => {
      expect(sql).toContain('FROM system.databases')
      expect(sql).toContain("startsWith(engine_full, 'HDFS(')")
      return [...remote, local]
        .filter(({ name }) => sql.includes(`'${name}'`))
    },
    listSchemaObjects: async (databases: string[]) => {
      catalog.push(databases)
      return [...remote.map(({ name }) => ({ kind: 'table', database: name, name: 'users' })),
        { kind: 'table', database: 'local', name: 'stray' }]
    },
  } as unknown as ClickHouseExecutor
  const drift = (definitions: typeof remote) =>
    buildDriftPayload({ check: { failOnExtraObjects: true } }, '/tmp/meta', createSnapshot(definitions), undefined, db)
  expect(await drift(remote)).toMatchObject({ drifted: false, actualCount: remote.length, extra: [] })
  expect(await drift([database({ name: 'mysql', engine: 'Atomic' }), database({ name: 'missing' })])).toMatchObject({
    drifted: true, extra: [], missing: ['database:missing'],
    objectDrift: expect.arrayContaining([expect.objectContaining({ code: 'database_engine_mismatch' })]),
  })
  for (const [expected, actual] of [['HDFS', 'S3'], ['S3', 'HDFS']] as const) {
    const name = actual.toLowerCase()
    expect(await drift([database({ name, engine: expected })])).toMatchObject({
      drifted: true, objectDrift: [expect.objectContaining({ code: 'database_engine_mismatch', expected, actual })],
    })
  }
  expect(catalog).toEqual([])
  for (const engine of ['Atomic', 'Memory', 'Ordinary', 'Replicated', 'Shared', 'Unknown']) {
    local.engine = engine
    expect(await drift([...remote, database({ name: 'local' })])).toMatchObject({
      drifted: true, extra: ['table:local.stray'],
    })
    expect(catalog.pop()).toEqual(['local'])
  }
})

describe('@chkit/cli drift comparer', () => {
  test('emits missing_object reason code when expected object is absent', () => {
    const result = compareSchemaObjects(
      [{ kind: 'table', database: 'app', name: 'events' }],
      [{ kind: 'table', database: 'app', name: 'users' }]
    )

    expect(result.missing).toEqual(['table:app.events'])
    expect(result.objectDrift).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'missing_object',
          object: 'table:app.events',
          expectedKind: 'table',
        }),
      ])
    )
  })

  test('treats a dictionary like other non-table kinds for existence drift', () => {
    const result = compareSchemaObjects(
      [{ kind: 'dictionary', database: 'app', name: 'users_dict' }],
      []
    )

    expect(result.missing).toEqual(['dictionary:app.users_dict'])
    expect(result.objectDrift).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'missing_object',
          object: 'dictionary:app.users_dict',
          expectedKind: 'dictionary',
        }),
      ])
    )
  })

  test('no drift when a dictionary exists on both sides', () => {
    const result = compareSchemaObjects(
      [{ kind: 'dictionary', database: 'app', name: 'users_dict' }],
      [{ kind: 'dictionary', database: 'app', name: 'users_dict' }]
    )

    expect(result.missing).toHaveLength(0)
    expect(result.extra).toHaveLength(0)
    expect(result.objectDrift).toHaveLength(0)
  })

  test('emits object-level drift reason codes', () => {
    const result = compareSchemaObjects(
      [
        { kind: 'table', database: 'app', name: 'events' },
        { kind: 'view', database: 'app', name: 'events_view' },
      ],
      [
        { kind: 'table', database: 'app', name: 'events' },
        { kind: 'materialized_view', database: 'app', name: 'events_view' },
        { kind: 'table', database: 'app', name: 'extra_table' },
      ]
    )

    expect(result.missing).toHaveLength(0)
    expect(result.extra).toEqual(['table:app.extra_table'])
    expect(result.kindMismatches).toEqual([
      {
        object: 'app.events_view',
        expected: 'view',
        actual: 'materialized_view',
      },
    ])
    expect(result.objectDrift.map((item) => item.code)).toEqual(
      expect.arrayContaining(['kind_mismatch', 'extra_object'])
    )
  })

  test('reports a changed comment on any object kind with both values (#464)', () => {
    const drift = compareObjectComments(
      [
        { kind: 'table', database: 'app', name: 'events', comment: 'a\\b' },
        { kind: 'view', database: 'app', name: 'v' },
        { kind: 'materialized_view', database: 'app', name: 'mv', comment: 'same' },
        { kind: 'dictionary', database: 'app', name: 'd', comment: 'dict' },
        { kind: 'table', database: 'app', name: 'missing', comment: 'x' },
      ],
      [
        { kind: 'table', database: 'app', name: 'events', comment: 'a\\b' },
        { kind: 'view', database: 'app', name: 'v', comment: 'server' },
        { kind: 'materialized_view', database: 'app', name: 'mv', comment: 'same' },
        { kind: 'dictionary', database: 'app', name: 'd', comment: '' },
      ]
    )
    expect(drift).toEqual([
      { code: 'comment_mismatch', object: 'app.v', expected: '', actual: 'server' },
      { code: 'comment_mismatch', object: 'app.d', expected: 'dict', actual: '' },
    ])
  })

  test('summarizes drift reason counts', () => {
    const summary = summarizeDriftReasons({
      objectDrift: [
        { code: 'missing_object', object: 'table:app.events' },
        { code: 'extra_object', object: 'table:app.tmp' },
      ],
      tableDrift: [
        {
          table: 'app.events',
          reasonCodes: ['changed_column', 'engine_mismatch'],
          missingColumns: [],
          extraColumns: [],
          changedColumns: ['ts'],
          settingDiffs: [],
          indexDiffs: [],
          ttlMismatch: false,
          engineMismatch: true,
          primaryKeyMismatch: false,
          orderByMismatch: false,
          uniqueKeyMismatch: false,
          sampleByMismatch: false,
          partitionByMismatch: false,
          projectionDiffs: [],
        },
      ],
    })

    expect(summary.total).toBe(4)
    expect(summary.object).toBe(2)
    expect(summary.table).toBe(2)
    expect(summary.counts.missing_object).toBe(1)
    expect(summary.counts.extra_object).toBe(1)
    expect(summary.counts.changed_column).toBe(1)
    expect(summary.counts.engine_mismatch).toBe(1)
  })

  test('returns null for equivalent table shape', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'ts', type: 'DateTime' },
      ],
      primaryKey: ['id'],
      orderBy: ['id', 'ts'],
      uniqueKey: ['id'],
      partitionBy: 'toYYYYMM(ts)',
      settings: { index_granularity: 8192 },
      indexes: [{ name: 'idx_ts', expression: 'ts', type: 'minmax', granularity: 1 }],
      projections: [{ name: 'p_recent', query: 'SELECT id ORDER BY ts DESC LIMIT 10' }],
      ttl: 'ts + INTERVAL 7 DAY',
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree()',
      primaryKey: '(id)',
      orderBy: '(id, ts)',
      uniqueKey: '(id)',
      partitionBy: 'toYYYYMM(ts)',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'ts', type: 'DateTime' },
      ],
      settings: { index_granularity: '8192' },
      indexes: [{ name: 'idx_ts', expression: 'ts', type: 'minmax', granularity: 1 }],
      projections: [{ name: 'p_recent', query: 'SELECT id ORDER BY ts DESC LIMIT 10' }],
      ttl: 'ts + INTERVAL 7 DAY',
    })

    expect(result).toBeNull()
  })

  test('equates inline Nullable types with the introspected nullable property', () => {
    for (const type of ['String', "DateTime64(3, 'UTC')", 'Decimal(12, 3)']) {
      const inline = { name: 'value', type: `Nullable(${type})` }
      const property = { name: 'value', type, nullable: true }
      expect(compareColumn(inline, property)).toBeNull()
      expect(compareColumn(property, inline)).toBeNull()
      expect(compareColumn(property, property)).toBeNull()
    }
  })

  test('equates a nullable LowCardinality column with the stored LowCardinality(Nullable(T))', () => {
    const stored = { name: 'value', type: 'LowCardinality(Nullable(String))' }
    const property = { name: 'value', type: 'LowCardinality(String)', nullable: true }
    expect(compareColumn(property, stored)).toBeNull()
    expect(compareColumn(stored, property)).toBeNull()
  })

  test('preserves real type, nullability and wrapper differences', () => {
    const differences: Array<[ColumnDefinition, ColumnDefinition]> = [
      [{ name: 'value', type: 'Nullable(String)' }, { name: 'value', type: 'String' }],
      [{ name: 'value', type: 'String' }, { name: 'value', type: 'String', nullable: true }],
      [{ name: 'value', type: 'Nullable(String)' }, { name: 'value', type: 'UInt64', nullable: true }],
      [{ name: 'value', type: 'Nullable(String)', nullable: true }, { name: 'value', type: 'String', nullable: true }],
      [{ name: 'value', type: 'Array(Nullable(String))' }, { name: 'value', type: 'Array(String)' }],
    ]
    for (const [expected, actual] of differences) {
      expect(compareColumn(expected, actual)).toMatchObject({
        changedColumns: ['value'],
        reasonCodes: ['changed_column'],
      })
      expect(compareColumn(actual, expected)?.changedColumns).toEqual(['value'])
    }
  })

  test('keeps defaults, comments and default kinds in nullable column comparisons', () => {
    const expected = { name: 'value', type: 'Nullable(String)', default: 'a', comment: 'original' }
    const actual = { name: 'value', type: 'String', nullable: true, default: "'a'", comment: 'original' }
    expect(compareColumn(expected, actual)).toBeNull()
    for (const column of [
      { ...actual, default: "'b'" },
      { ...actual, comment: 'changed' },
      { ...actual, defaultKind: 'MATERIALIZED' },
    ] satisfies ColumnDefinition[]) {
      expect(compareColumn(expected, column)?.changedColumns).toEqual(['value'])
    }
  })

  // #383: a codec added, removed or changed on the server is drift, while the
  // forms ClickHouse fills in (ZSTD(1), LZ4HC(0), no DoubleDelta width, no FPC
  // float size) are not.
  test('compares column codecs in the form ClickHouse stores them', () => {
    const column = { name: 'value', type: 'Float64' }
    const live = (compressionCodec: string) => ({ ...column, codec: parseCodec(compressionCodec) })
    expect(compareColumn({ ...column, codec: { kind: 'ZSTD' } }, live('CODEC(ZSTD(1))'))).toBeNull()
    expect(compareColumn({ ...column, codec: { kind: 'LZ4HC' } }, live('CODEC(LZ4HC(0))'))).toBeNull()
    expect(compareColumn(
      { ...column, codec: [{ kind: 'DoubleDelta', size: 8 }, { kind: 'FPC', level: 12, floatSize: 8 }, { kind: 'LZ4' }] },
      live('CODEC(DoubleDelta, FPC(12), LZ4)')
    )).toBeNull()
    expect(compareColumn(column, live(''))).toBeNull()

    const differences: Array<[ColumnDefinition, ColumnDefinition]> = [
      [{ ...column, codec: { kind: 'ZSTD', level: 3 } }, live('CODEC(LZ4)')],
      [column, live('CODEC(ZSTD(3))')],
      [{ ...column, codec: { kind: 'ZSTD', level: 3 } }, live('')],
      [{ ...column, codec: [{ kind: 'Delta', size: 1 }, { kind: 'LZ4' }] }, live('CODEC(Delta(8), LZ4)')],
      [{ ...column, codec: [{ kind: 'FPC', level: 12, floatSize: 8 }, { kind: 'LZ4' }] }, live('CODEC(FPC(5), LZ4)')],
    ]
    for (const [expected, actual] of differences) {
      expect(compareColumn(expected, actual)).toMatchObject({
        changedColumns: ['value'],
        reasonCodes: ['changed_column'],
      })
    }
  })

  // #194: ClickHouse derives PRIMARY KEY from ORDER BY when it is omitted, then
  // omits it from SHOW CREATE. A pulled schema carries the derived primary key,
  // so the live table (no PRIMARY KEY) must not read as drift against it.
  test('treats a primary key derived from ORDER BY as clean', () => {
    const expected = table({
      database: 'bi',
      name: 'price_history',
      engine: 'MergeTree()',
      columns: [
        { name: 'day', type: 'Date' },
        { name: 'csin', type: 'String' },
      ],
      primaryKey: ['day', 'csin'], // what `chkit pull` writes out (derived)
      orderBy: ['day', 'csin'],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree()',
      primaryKey: undefined, // live table has no PRIMARY KEY clause
      orderBy: '(day, csin)',
      columns: [
        { name: 'day', type: 'Date' },
        { name: 'csin', type: 'String' },
      ],
      settings: {},
      indexes: [],
      projections: [],
    })

    expect(result).toBeNull()
  })

  test('still reports primary_key_mismatch when the keys genuinely differ', () => {
    const expected = table({
      database: 'bi',
      name: 'price_history',
      engine: 'MergeTree()',
      columns: [
        { name: 'day', type: 'Date' },
        { name: 'csin', type: 'String' },
      ],
      primaryKey: ['day'],
      orderBy: ['day', 'csin'],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree()',
      primaryKey: '(csin)',
      orderBy: '(day, csin)',
      columns: [
        { name: 'day', type: 'Date' },
        { name: 'csin', type: 'String' },
      ],
      settings: {},
      indexes: [],
      projections: [],
    })

    expect(result?.reasonCodes).toContain('primary_key_mismatch')
  })

  // ClickHouse rewrites a single-column `INDEX (id)` to `INDEX id`, so a schema
  // written with parens must not read as drift against the live table.
  test('treats an index-only projection as clean regardless of index parens', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'receiver', type: 'String' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
      projections: [{ name: 'by_receiver', index: '(receiver)', type: 'basic' }],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree()',
      primaryKey: '(id)',
      orderBy: '(id)',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'receiver', type: 'String' },
      ],
      settings: {},
      indexes: [],
      projections: [{ name: 'by_receiver', index: 'receiver', type: 'basic' }],
    })

    expect(result).toBeNull()
  })

  test('the formatter receives the same sampling and sort key bytes as CREATE', () => {
    const columns = [{ name: 'id', type: 'UInt64' }]
    const raw = "cityHash64(id, 'A\\  B')"
    const stored = "cityHash64(id, 'A\\\\  B')"
    const expected = table({ database: 'app', name: 'events', engine: 'MergeTree()', columns, orderBy: [raw], sampleBy: raw })
    const live = { engine: 'MergeTree()', columns, orderBy: stored, sampleBy: stored, settings: {}, indexes: [], projections: [] }
    const canonicalizer: SqlCanonicalizer = {
      expression: sql => sql === raw ? "cityHash64(id, 'A\\\\\\x20\\x20B')" : sql,
      query: () => null,
    }
    expect(compareTableShape(expected, live, canonicalizer)).toBeNull()
    expect(compareTableShape(expected, { ...live, sampleBy: "cityHash64(id, 'A B')" }, canonicalizer)?.reasonCodes)
      .toEqual(['sample_by_mismatch'])
  })

  test('key expressions with a shorthand cast keep their spelling without a formatter', () => {
    const columns = [{ name: 'id', type: 'UInt64' }]
    const key = 'cityHash64(id, (1,  2)::String)'
    const other = key.replace('  ', ' ')
    const expected = table({ database: 'app', name: 'events', engine: 'MergeTree()', columns, orderBy: [key], sampleBy: key })
    expect(compareTableShape(expected, {
      engine: 'MergeTree()', columns, orderBy: other, sampleBy: other, settings: {}, indexes: [], projections: [],
    })?.reasonCodes).toEqual(['primary_key_mismatch', 'order_by_mismatch', 'sample_by_mismatch'])
  })

  test('sampling compares equivalent operators without hiding a changed divisor', () => {
    const columns = [{ name: 'id', type: 'UInt64' }]
    const expected = table({
      database: 'app', name: 'events', engine: 'MergeTree()', columns,
      orderBy: ['modulo(id, 8)'], sampleBy: 'id % 8',
    })
    const compare = (sampleBy: string) => compareTableShape(expected, {
      engine: 'MergeTree()', columns, orderBy: 'modulo(id, 8)', sampleBy, settings: {}, indexes: [], projections: [],
    })
    expect(compare('modulo(`id`, 8)')).toBeNull()
    expect(compare('modulo(id, 9)')?.reasonCodes).toEqual(['sample_by_mismatch'])
  })

  test('index projections compare escaped bytes without a canonicalizer', () => {
    const columns = [{ name: 's', type: 'String' }]
    const expected = table({
      database: 'app', name: 'events', engine: 'MergeTree()', columns, orderBy: ['s'],
      projections: [{ name: 'p', index: "s = '\\x09\\x0a\\x0d\\x0c\\x00\\x08'", type: 'basic' }],
    })
    const compare = (index: string) => compareTableShape(expected, {
      engine: 'MergeTree()', columns, primaryKey: 's', orderBy: 's', settings: {}, indexes: [],
      projections: [{ name: 'p', index, type: 'basic' }],
    })
    expect(compare("s = '\\t\\n\\r\\f\\0\\b'")).toBeNull()
    expect(compare("s = '\\\\t\\n\\r\\f\\0\\b'")?.projectionDiffs).toEqual(['p'])
  })

  // chkit renders `INDEX name (expr)` and ClickHouse keeps the parentheses in
  // system.data_skipping_indices.expr, so a freshly applied index read back as
  // drift.
  test('treats a skip index as clean when ClickHouse keeps the enclosing parens', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'a', type: 'String' },
        { name: 'b', type: 'String' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
      indexes: [
        { name: 'idx_lower', expression: 'lower(a)', type: 'ngrambf_v1', ngramSize: 3, sizeBytes: 4096, hashFunctions: 2, randomSeed: 0, granularity: 1 },
        { name: 'idx_sum', expression: '(a) || (b)', type: 'set', maxRows: 0, granularity: 1 },
      ],
    })

    const liveLower = { name: 'idx_lower', expression: '(lower(a))', type: 'ngrambf_v1' as const, ngramSize: 3, sizeBytes: 4096, hashFunctions: 2, randomSeed: 0, granularity: 1 }
    const liveConcat = { name: 'idx_sum', expression: '((a) || (b))', type: 'set' as const, maxRows: 0, granularity: 1 }
    const actual = {
      engine: 'MergeTree()',
      primaryKey: '(id)',
      orderBy: '(id)',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'a', type: 'String' },
        { name: 'b', type: 'String' },
      ],
      settings: {},
      indexes: [liveLower, liveConcat],
      projections: [],
    }

    expect(compareTableShape(expected, actual)).toBeNull()
    expect(
      compareTableShape(expected, {
        ...actual,
        indexes: [liveLower, { ...liveConcat, expression: '(a) || (b) || (a)' }],
      })?.reasonCodes
    ).toContain('index_mismatch')
  })

  // A schema may write more than one pair (`((s))`); ObsessionDB keeps the one
  // chkit renders and stock ClickHouse none, so every enclosing pair is peeled,
  // quote-aware (#512).
  test.each([
    ['((lower(a)))', 'lower(a)'],
    ['((lower(a)))', '(lower(a))'],
    ["(a = ')(')", "a = ')('"],
    ['((a, b))', 'a, b'],
  ])('treats the skip index expression %s as clean against the stored %s', (declared, stored) => {
    const index = { name: 'idx', type: 'set' as const, maxRows: 0, granularity: 1 }
    const columns = [
      { name: 'id', type: 'UInt64' },
      { name: 'a', type: 'String' },
      { name: 'b', type: 'String' },
    ]
    const expected = table({
      database: 'app', name: 'events', engine: 'MergeTree()', columns, primaryKey: ['id'], orderBy: ['id'],
      indexes: [{ ...index, expression: declared }],
    })
    const actual = {
      engine: 'MergeTree()', primaryKey: '(id)', orderBy: '(id)', columns, settings: {},
      indexes: [{ ...index, expression: stored }], projections: [],
    }
    expect(compareTableShape(expected, actual)).toBeNull()
    expect(
      compareTableShape(expected, { ...actual, indexes: [{ ...index, expression: `(${stored}) || 'x'` }] })?.reasonCodes
    ).toContain('index_mismatch')
  })

  test('peels only the skip index parentheses that enclose the expression, reading heredocs as strings', () => {
    const columns = [{ name: 'id', type: 'UInt64' }, { name: 'a', type: 'String' }]
    const index = { name: 'idx', type: 'set' as const, maxRows: 0, granularity: 1 }
    const expected = table({
      database: 'app', name: 'events', engine: 'MergeTree()', columns, primaryKey: ['id'], orderBy: ['id'],
      indexes: [{ ...index, expression: '((equals(a, $$($$)) OR (equals(a, $$)$$)))' }],
    })
    const actual = {
      engine: 'MergeTree()', primaryKey: '(id)', orderBy: '(id)', columns, settings: {},
      indexes: [{ ...index, expression: "equals(a, '(') OR equals(a, ')')" }], projections: [],
    }
    expect(collectTableSqlFragments(expected, actual).expressions).toContain('(equals(a, $$($$)) OR (equals(a, $$)$$))')
  })

  test('reports projection_mismatch when an index projection changes type', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'receiver', type: 'String' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
      projections: [{ name: 'by_receiver', index: 'receiver, id', type: 'basic' }],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree()',
      primaryKey: '(id)',
      orderBy: '(id)',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'receiver', type: 'String' },
      ],
      settings: {},
      indexes: [],
      projections: [{ name: 'by_receiver', index: 'receiver', type: 'basic' }],
    })

    expect(result?.reasonCodes).toContain('projection_mismatch')
    expect(result?.projectionDiffs).toEqual(['by_receiver'])
  })

  // A SELECT projection and an index-only projection sharing a name are
  // different objects; the fingerprint must not collapse them.
  test('reports projection_mismatch when a select projection becomes index-only', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'receiver', type: 'String' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
      projections: [{ name: 'p', index: 'receiver', type: 'basic' }],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree()',
      primaryKey: '(id)',
      orderBy: '(id)',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'receiver', type: 'String' },
      ],
      settings: {},
      indexes: [],
      projections: [{ name: 'p', query: 'SELECT receiver' }],
    })

    expect(result?.reasonCodes).toContain('projection_mismatch')
  })

  test('treats quoted string defaults and implicit engine settings as equivalent', () => {
    const expected = table({
      database: 'app',
      name: 'users',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'source', type: 'String', default: 'web' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree()',
      primaryKey: '(id)',
      orderBy: '(id)',
      uniqueKey: undefined,
      partitionBy: undefined,
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'source', type: 'String', default: "'web'" },
      ],
      settings: {
        index_granularity: '8192',
        storage_policy: 'default',
      },
      indexes: [],
      projections: [],
      ttl: undefined,
    })

    expect(result).toBeNull()
  })

  // #234: snapshot columns hold the fn: string; a raw { expression } must
  // compare the same way, never as the text "[object Object]".
  test('compares { expression } and fn: defaults with the introspected expression', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'updated_at', type: 'DateTime64(3)', default: { expression: 'now64(3)' } },
        { name: 'created_at', type: 'DateTime64(3)', default: 'fn:now64(3)' },
        { name: 'seen_at', type: 'DateTime', default: { expression: 'now() -- set on insert' } },
        { name: 'note', type: 'String', default: 'a -- b' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree',
      primaryKey: undefined,
      orderBy: 'id',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'updated_at', type: 'DateTime64(3)', default: 'now64(3)' },
        { name: 'created_at', type: 'DateTime64(3)', default: 'now64(3)' },
        { name: 'seen_at', type: 'DateTime', default: 'now()' },
        { name: 'note', type: 'String', default: "'a -- b'" },
      ],
      settings: {},
      indexes: [],
      projections: [],
    })

    expect(result).toBeNull()
  })

  test('reports changed_column when an { expression } default differs from the live one', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'updated_at', type: 'DateTime64(3)', default: { expression: 'now64(3)' } },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree',
      primaryKey: undefined,
      orderBy: 'id',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'updated_at', type: 'DateTime64(3)', default: 'now()' },
      ],
      settings: {},
      indexes: [],
      projections: [],
    })

    expect(result?.reasonCodes).toEqual(['changed_column'])
    expect(result?.changedColumns).toEqual(['updated_at'])
  })

  // Pins the comparison documented under `default` in the DSL reference and in
  // cli/drift.md: tokens, with comments, whitespace and outer parentheses
  // ignored, against the formatting ClickHouse stores. Update those docs
  // together with this test when the comparison changes.
  test('compares expression defaults token by token with the formatting ClickHouse stores', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'label', type: 'String', default: { expression: "concat('id-',\n  toString(id))" } },
        { name: 'kind', type: 'String', default: { expression: "multiIf(\n  id = 1, 'first',\n  'other')" } },
        { name: 'next_id', type: 'UInt64', default: { expression: 'id+1' } },
        { name: 'upper_now', type: 'DateTime', default: { expression: 'NOW()' } },
        { name: 'id_text', type: 'String', default: { expression: 'id::String' } },
        { name: 'later', type: 'DateTime', default: { expression: 'now() + INTERVAL 1 DAY' } },
        { name: 'day', type: 'Date', defaultKind: 'MATERIALIZED', default: { expression: 'toDate(upper_now)' } },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
    })

    // system.columns.default_expression for these defaults on ClickHouse 26.3.
    const result = compareTableShape(expected, {
      engine: 'MergeTree',
      primaryKey: undefined,
      orderBy: 'id',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'label', type: 'String', default: "concat('id-', toString(id))" },
        { name: 'kind', type: 'String', default: "multiIf(id = 1, 'first', 'other')" },
        { name: 'next_id', type: 'UInt64', default: 'id + 1' },
        { name: 'upper_now', type: 'DateTime', default: 'now()' },
        { name: 'id_text', type: 'String', default: "CAST(id, 'String')" },
        { name: 'later', type: 'DateTime', default: 'now() + toIntervalDay(1)' },
        { name: 'day', type: 'Date', defaultKind: 'MATERIALIZED', default: 'toDate(upper_now)' },
      ],
      settings: {},
      indexes: [],
      projections: [],
    })

    // Whitespace and line breaks match; ClickHouse's canonical spellings do not.
    expect(result?.changedColumns).toEqual(['id_text', 'later', 'upper_now'])
  })

  // The shared SQL lexer strips every comment ClickHouse accepts before the
  // comparison, so a comment the fingerprint alone cannot skip (`#`, `//`,
  // nested `/* */`, an apostrophe inside one) does not read as drift.
  test('ignores every kind of comment in an expression default', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'hash', type: 'DateTime', default: { expression: "now() # it's the insert time" } },
        { name: 'bang', type: 'DateTime', default: 'fn:now() #! server clock' },
        { name: 'slashes', type: 'Date', default: { expression: 'today() // server date' } },
        { name: 'nested', type: 'DateTime', default: 'fn:now() /* a /* nested */ comment */' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree',
      primaryKey: undefined,
      orderBy: 'id',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'hash', type: 'DateTime', default: 'now()' },
        { name: 'bang', type: 'DateTime', default: 'now()' },
        { name: 'slashes', type: 'Date', default: 'today()' },
        { name: 'nested', type: 'DateTime', default: 'now()' },
      ],
      settings: {},
      indexes: [],
      projections: [],
    })

    expect(result).toBeNull()
  })

  test('treats SharedMergeTree and MergeTree as equivalent engine families', () => {
    const expected = table({
      database: 'app',
      name: 'users',
      engine: 'MergeTree()',
      columns: [{ name: 'id', type: 'UInt64' }],
      primaryKey: ['id'],
      orderBy: ['id'],
    })

    const result = compareTableShape(expected, {
      engine: 'SharedMergeTree',
      primaryKey: '(id)',
      orderBy: '(id)',
      uniqueKey: undefined,
      partitionBy: undefined,
      columns: [{ name: 'id', type: 'UInt64' }],
      settings: {},
      indexes: [],
      projections: [],
      ttl: undefined,
    })

    expect(result).toBeNull()
  })

  // ObsessionDB and ClickHouse Cloud store Replicated* as Shared*, without the path and replica (#669).
  const replicatedOnShared: Array<[string, string, boolean]> = [
    ['ReplicatedMergeTree()', 'SharedMergeTree', false],
    ["ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')", 'SharedMergeTree', false],
    ["ReplicatedReplacingMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}', v)", 'SharedReplacingMergeTree(v)', false],
    ['ReplicatedReplacingMergeTree(v)', 'SharedReplacingMergeTree(v)', false],
    // ObsessionDB keeps an expression path as written.
    [
      "ReplicatedReplacingMergeTree(concat('/clickhouse/tables/', currentDatabase()), '{replica}', v)",
      "SharedReplacingMergeTree(concat('/clickhouse/tables/', currentDatabase()), '{replica}', v)",
      false,
    ],
    ['ReplicatedReplacingMergeTree($$/clickhouse/tables/{uuid}$$, $${replica}$$, v)', 'SharedReplacingMergeTree(v)', false],
    ['ReplicatedVersionedCollapsingMergeTree(id, v)', 'SharedVersionedCollapsingMergeTree(id, v)', false],
    ['ReplicatedReplacingMergeTree(v)', 'SharedMergeTree', true],
    ["ReplicatedReplacingMergeTree('/p', '{replica}', v)", 'SharedReplacingMergeTree(id)', true],
    // A server without Shared engines really has a non-replicated table.
    ['ReplicatedMergeTree()', 'MergeTree', true],
  ]
  for (const [expectedEngine, actualEngine, mismatch] of replicatedOnShared) {
    test(`${expectedEngine} against ${actualEngine} ${mismatch ? 'is' : 'is not'} an engine mismatch`, () => {
      const expected = table({
        database: 'app',
        name: 'users',
        engine: expectedEngine,
        columns: [{ name: 'id', type: 'UInt64' }, { name: 'v', type: 'UInt64' }],
        primaryKey: ['id'],
        orderBy: ['id'],
      })

      const result = compareTableShape(expected, {
        engine: actualEngine,
        primaryKey: '(id)',
        orderBy: '(id)',
        uniqueKey: undefined,
        partitionBy: undefined,
        columns: [{ name: 'id', type: 'UInt64' }, { name: 'v', type: 'UInt64' }],
        settings: {},
        indexes: [],
        projections: [],
        ttl: undefined,
      })

      expect(result?.engineMismatch ?? false).toBe(mismatch)
    })
  }

  // Column names and string literals in engine arguments are case-sensitive (#673).
  // The server rewrites the case of function names and operator keywords only.
  const engineArgumentCase: Array<[string, string, boolean]> = [
    ['CollapsingMergeTree(Sign)', 'CollapsingMergeTree(sign)', true],
    ['ReplacingMergeTree(Ver)', 'ReplacingMergeTree(ver)', true],
    ['VersionedCollapsingMergeTree(Sign, Version)', 'VersionedCollapsingMergeTree(sign, Version)', true],
    ['SummingMergeTree((Value, Version))', 'SummingMergeTree((value, Version))', true],
    ["GraphiteMergeTree('graphite_rollup')", "GraphiteMergeTree('Graphite_Rollup')", true],
    ["ReplicatedReplacingMergeTree('/p', '{replica}', Ver)", 'SharedReplacingMergeTree(ver)', true],
    ["Distributed(c, app, t, Sign)", "Distributed('c', 'app', 't', sign)", true],
    ['ReplacingMergeTree(And)', 'ReplacingMergeTree(and)', true],
    ['SummingMergeTree((From, Value))', 'SummingMergeTree((from, Value))', true],
    ['CollapsingMergeTree(Sign)', 'CollapsingMergeTree(Sign)', false],
    ['ReplacingMergeTree( Ver )', 'ReplacingMergeTree(Ver)', false],
    ["ReplicatedReplacingMergeTree('/p', '{replica}', Ver)", 'SharedReplacingMergeTree(Ver)', false],
    ['Distributed(c, app, t, RAND())', "Distributed('c', 'app', 't', rand())", false],
    ['Distributed(c, app, t, If(Sign > 1, 1, 0))', "Distributed('c', 'app', 't', if(Sign > 1, 1, 0))", false],
    ['Distributed(c, app, t, Path is not null and TRUE)', "Distributed('c', 'app', 't', Path IS NOT NULL AND true)", false],
    ['Distributed(c, app, t, id is distinct from 0)', "Distributed('c', 'app', 't', id IS DISTINCT FROM 0)", false],
    ["Distributed(c, app, t, s not like 'a')", "Distributed('c', 'app', 't', s NOT LIKE 'a')", false],
  ]
  // A quoted name compares as the server writes it back (#679).
  const engineQuoting: Array<[string, string, boolean]> = [
    // The server writes the Null engine as `Null`.
    ['Null', '`Null`', false],
    ['Null()', '`Null`', false],
    ['`Null`', '`Null`', false],
    // It writes a quoted name bare unless the name needs its quotes.
    ['ReplacingMergeTree(`Ver`)', 'ReplacingMergeTree(Ver)', false],
    ['ReplacingMergeTree("Ver")', 'ReplacingMergeTree(Ver)', false],
    ['`ReplacingMergeTree`(Ver)', 'ReplacingMergeTree(Ver)', false],
    ['ReplacingMergeTree(`from`)', 'ReplacingMergeTree(from)', false],
    ['ReplacingMergeTree(`And`)', 'ReplacingMergeTree(And)', false],
    ['SummingMergeTree((`Value`, `my v`))', 'SummingMergeTree((Value, `my v`))', false],
    ['Distributed(c, app, t, sipHash64(`my id`, `id`))', "Distributed('c', 'app', 't', sipHash64(`my id`, id))", false],
    ['ReplacingMergeTree(`my ver`)', 'ReplacingMergeTree(`my ver`)', false],
    ['ReplacingMergeTree("my ver")', 'ReplacingMergeTree(`my ver`)', false],
    ['ReplacingMergeTree(`a.b`)', 'ReplacingMergeTree(`a.b`)', false],
    ['ReplacingMergeTree(`1v`)', 'ReplacingMergeTree(`1v`)', false],
    ['ReplacingMergeTree(`a``b`)', 'ReplacingMergeTree(`a\\`b`)', false],
    ['ReplacingMergeTree(`null`)', 'ReplacingMergeTree(`null`)', false],
    ['ReplacingMergeTree(`select`)', 'ReplacingMergeTree(`select`)', false],
    // Newer servers quote `cube` as a keyword, older ones write it bare.
    ['ReplacingMergeTree(`cube`)', 'ReplacingMergeTree(cube)', false],
    ['ReplacingMergeTree(`cube`)', 'ReplacingMergeTree(`cube`)', false],
    // Quoting that changes the name or what it means still counts: a bare `true` or `nan` is a literal.
    ['ReplacingMergeTree(`Ver`)', 'ReplacingMergeTree(ver)', true],
    ['ReplacingMergeTree(`from`)', 'ReplacingMergeTree(From)', true],
    ['ReplacingMergeTree(`my ver`)', 'ReplacingMergeTree(`my Ver`)', true],
    ['ReplacingMergeTree(`a.b`)', 'ReplacingMergeTree(a.b)', true],
    ['ReplacingMergeTree(`ab`)', 'ReplacingMergeTree(`a\\`b`)', true],
    ['ReplacingMergeTree(`Null`)', 'ReplacingMergeTree(`null`)', true],
    ['ReplacingMergeTree(`true`)', 'ReplacingMergeTree(true)', true],
    ['ReplacingMergeTree(`nan`)', 'ReplacingMergeTree(nan)', true],
    // In an expression, as the server writes a sharding key back.
    ['Distributed(c, app, t, cityHash64(`And` + 1))', "Distributed('c', 'app', 't', cityHash64(And + 1))", false],
    ['Distributed(c, app, t, cityHash64(`And` + 1))', "Distributed('c', 'app', 't', cityHash64(and + 1))", true],
    ['Distributed(c, app, t, if(`And` > 1, 1, 0))', "Distributed('c', 'app', 't', if(And > 1, 1, 0))", false],
    ['Distributed(c, app, t, if(And > 1, 1, 0))', "Distributed('c', 'app', 't', if(and > 1, 1, 0))", true],
    ['Distributed(c, app, t, `And` AND `and`)', "Distributed('c', 'app', 't', And AND and)", false],
    ['Distributed(c, app, t, `and` AND `And`)', "Distributed('c', 'app', 't', And AND and)", true],
    ['Distributed(c, app, t, cityHash64(`cube` + 1))', "Distributed('c', 'app', 't', cityHash64(cube + 1))", false],
    ['Distributed(c, app, t, cityHash64(`select` + 1))', "Distributed('c', 'app', 't', cityHash64(`select` + 1))", false],
    ['Distributed(c, app, t, cityHash64(`my v` + 1))', "Distributed('c', 'app', 't', cityHash64(`my v` + 1))", false],
    ['Distributed(c, app, t, cityHash64(`true` + 1))', "Distributed('c', 'app', 't', cityHash64(true + 1))", true],
  ]
  for (const [expectedEngine, actualEngine, mismatch] of [...engineArgumentCase, ...engineQuoting]) {
    test(`engine ${expectedEngine} against ${actualEngine} ${mismatch ? 'is' : 'is not'} a mismatch`, () => {
      const expected = table({
        database: 'app',
        name: 'events',
        engine: expectedEngine,
        columns: [{ name: 'id', type: 'UInt64' }],
        primaryKey: ['id'],
        orderBy: ['id'],
      })

      const result = compareTableShape(expected, {
        engine: actualEngine,
        primaryKey: '(id)',
        orderBy: '(id)',
        uniqueKey: undefined,
        partitionBy: undefined,
        columns: [{ name: 'id', type: 'UInt64' }],
        settings: {},
        indexes: [],
        projections: [],
        ttl: undefined,
      })

      expect(result?.engineMismatch ?? false).toBe(mismatch)
    })
  }

  test('emits reason codes for semantic drift', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'ts', type: 'DateTime' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
      uniqueKey: ['id'],
      settings: { index_granularity: 8192 },
      projections: [{ name: 'p_recent', query: 'SELECT id ORDER BY ts DESC LIMIT 10' }],
      ttl: 'ts + INTERVAL 7 DAY',
    })

    const result = compareTableShape(expected, {
      engine: 'ReplacingMergeTree()',
      primaryKey: '(ts)',
      orderBy: '(id, ts)',
      uniqueKey: '(ts)',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'ts', type: 'DateTime64(3)' },
        { name: 'source', type: 'String' },
      ],
      settings: { index_granularity: '4096' },
      indexes: [{ name: 'idx_source', expression: 'source', type: 'set', maxRows: 0, granularity: 1 }],
      projections: [{ name: 'p_fresh', query: 'SELECT id ORDER BY id LIMIT 5' }],
      ttl: undefined,
    })

    expect(result).toBeTruthy()
    if (!result) return
    expect(result.reasonCodes).toEqual(
      expect.arrayContaining([
        'changed_column',
        'extra_column',
        'setting_mismatch',
        'index_mismatch',
        'ttl_mismatch',
        'engine_mismatch',
        'primary_key_mismatch',
        'order_by_mismatch',
        'unique_key_mismatch',
        'projection_mismatch',
      ])
    )
    expect(result.engineMismatch).toBe(true)
    expect(result.primaryKeyMismatch).toBe(true)
    expect(result.orderByMismatch).toBe(true)
    expect(result.uniqueKeyMismatch).toBe(true)
    expect(result.projectionDiffs).toEqual(['p_fresh', 'p_recent'])
  })

  test('partition bytes compare without the server formatter', () => {
    const expected = table({
      database: 'app', name: 'events', engine: 'MergeTree()', orderBy: ['id'],
      columns: [{ name: 'id', type: 'UInt32' }, { name: 's', type: 'String' }],
    })
    const compareSQL = (left: string, right: string) => compareTableShape(
      { ...expected, partitionBy: left },
      {
        columns: expected.columns, engine: expected.engine, orderBy: 'id',
        partitionBy: right, settings: {}, indexes: [], projections: [],
      }
    )
    const compare = (left: string, right: string) => compareSQL(`s = '${left}'`, `s = '${right}'`)
    for (const value of ['( 1 )', '[ 1 ]', '( 1 , 2 )']) {
      const expr = `s = ${value}::String`
      expect(compareSQL(expr, expr.replace(value, value.replaceAll(' ', '')))?.reasonCodes).toEqual(['partition_by_mismatch'])
    }
    for (const expr of ["s != 'A  B'", "s IN ('A  B', 'C')", "(s = 'A  B', id % 4)"]) {
      expect(compareSQL(expr, expr.replace('  ', '\\x20\\x20'))).toBeNull()
      expect(compareSQL(expr, expr.replace('  ', ' '))?.reasonCodes).toEqual(['partition_by_mismatch'])
    }
    expect(compareSQL("s = 'A  B'", 's = $$A  B$$')).toBeNull()
    for (const sql of ['s = ‘A  B’', 's = $$A  B$$', 's = $tag$A  B$tag$']) {
      expect(compareSQL(sql, sql.replace('  ', ' '))?.reasonCodes).toEqual(['partition_by_mismatch'])
    }
    expect(compare('\\x09', '\\t')).toBeNull()
    expect(compare('\\xff', '\\xFF')).toBeNull()
    expect(compare('\\xEF\\xBF\\xBD', '�')).toBeNull()
    for (const [left, right] of [
      ['\\t', '\\\\t'], ['\\t', '\\n'], ['\\0', '\\xFF'], ['\\xFF', '�'], ['\\xFF', '\\xEF\\xBF\\xBD'],
      ['\\xFF', 'ÿ'], ['\\t\\xQ0', '\\x09\\xQ0'],
    ] as const) {
      expect(compare(left, right)?.reasonCodes).toEqual(['partition_by_mismatch'])
      expect(compare(right, left)?.reasonCodes).toEqual(['partition_by_mismatch'])
    }
  })

  test('emits partition_by_mismatch when partition clause differs', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'ts', type: 'DateTime' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
      partitionBy: 'toYYYYMM(ts)',
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree()',
      primaryKey: '(id)',
      orderBy: '(id)',
      uniqueKey: undefined,
      partitionBy: 'toYYYYMMDD(ts)',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'ts', type: 'DateTime' },
      ],
      settings: {},
      indexes: [],
      projections: [],
      ttl: undefined,
    })

    expect(result).toBeTruthy()
    if (!result) return
    expect(result.reasonCodes).toContain('partition_by_mismatch')
    expect(result.partitionByMismatch).toBe(true)
  })

  // #232: comment markers inside a literal default are text, not comments.
  test('compares literal defaults as values, so comment markers inside them are not drift', () => {
    const expected = table({
      database: 'app',
      name: 'notes',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'note', type: 'String', default: 'a -- b' },
        { name: 'tag', type: 'String', default: '# x' },
        { name: 'link', type: 'String', default: 'http://x' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree',
      primaryKey: undefined,
      orderBy: 'id',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'note', type: 'String', default: "'a -- b'" },
        { name: 'tag', type: 'String', default: "'# x'" },
        { name: 'link', type: 'String', default: "'http://x'" },
      ],
      settings: {},
      indexes: [],
      projections: [],
    })

    expect(result).toBeNull()
  })

  // #232: ClickHouse stores no comments, so commented schema SQL must compare
  // equal to what it reports back.
  test('ignores comments in expression defaults, TTL, partition, index and projection SQL', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'name', type: 'String' },
        { name: 'ts', type: 'DateTime', default: 'fn:now() /* server time */' },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
      partitionBy: 'toYYYYMM(ts) -- monthly',
      ttl: 'ts + toIntervalDay(30) // retention',
      indexes: [{ name: 'idx_name', expression: 'lower(name) -- case-insensitive', type: 'bloom_filter', granularity: 1 }],
      projections: [{ name: 'p_recent', query: 'SELECT id, ts # newest first\nORDER BY ts' }],
    })

    const result = compareTableShape(expected, {
      engine: 'MergeTree',
      primaryKey: undefined,
      orderBy: 'id',
      partitionBy: 'toYYYYMM(ts)',
      ttl: 'ts + toIntervalDay(30)',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'name', type: 'String' },
        { name: 'ts', type: 'DateTime', default: 'now()' },
      ],
      settings: {},
      indexes: [{ name: 'idx_name', expression: 'lower(name)', type: 'bloom_filter', granularity: 1 }],
      projections: [{ name: 'p_recent', query: 'SELECT id, ts ORDER BY ts' }],
    })

    expect(result).toBeNull()
  })

  // #232: chkit backticks key columns in the DDL, so `--`, `#` or `//` in a key
  // column's name is part of the name. ClickHouse reports the key backticked.
  for (const column of ['user--id', '# visits', 'a//b']) {
    test(`compares the key column ${column} as a name, not as a comment`, () => {
      const expected = table({
        database: 'app',
        name: 'visits',
        engine: 'MergeTree()',
        columns: [{ name: column, type: 'UInt64' }],
        primaryKey: [column],
        orderBy: [column],
        uniqueKey: [column],
      })

      const result = compareTableShape(expected, {
        engine: 'MergeTree',
        primaryKey: undefined,
        orderBy: `\`${column}\``,
        uniqueKey: `\`${column}\``,
        columns: [{ name: column, type: 'UInt64' }],
        settings: {},
        indexes: [],
        projections: [],
      })

      expect(result).toBeNull()
    })
  }

  // Unquoted, `user--id` would comment out the rest of the key: the schema's
  // `user--id, ts` would read as `user` and the live `(user--id, ts)` as `(user`.
  test('compares the key columns after one whose name holds a comment marker', () => {
    const expected = table({
      database: 'app',
      name: 'visits',
      engine: 'MergeTree()',
      columns: [
        { name: 'user--id', type: 'UInt64' },
        { name: 'ts', type: 'DateTime' },
        { name: 'received_at', type: 'DateTime' },
      ],
      primaryKey: ['user--id'],
      orderBy: ['user--id', 'ts'],
    })
    const live = (orderBy: string) =>
      compareTableShape(expected, {
        engine: 'MergeTree',
        primaryKey: '`user--id`',
        orderBy,
        columns: [
          { name: 'user--id', type: 'UInt64' },
          { name: 'ts', type: 'DateTime' },
          { name: 'received_at', type: 'DateTime' },
        ],
        settings: {},
        indexes: [],
        projections: [],
      })

    expect(live('(`user--id`, ts)')).toBeNull()
    expect(live('(`user--id`, `received_at`)')?.reasonCodes).toEqual(['order_by_mismatch'])
  })

  // The live clause loses its backticks before its parentheses are unwrapped;
  // the rest must not be read as SQL again, where `--` would start a comment.
  test('compares a parenthesized partition clause past a quoted name that holds --', () => {
    const expected = table({
      database: 'app',
      name: 'visits',
      engine: 'MergeTree()',
      columns: [
        { name: 'user--id', type: 'UInt64' },
        { name: 'ts', type: 'DateTime' },
      ],
      primaryKey: ['user--id'],
      orderBy: ['user--id'],
      partitionBy: '(toYYYYMM(ts), `user--id` % 4)',
    })
    const live = (partitionBy: string) =>
      compareTableShape(expected, {
        engine: 'MergeTree',
        primaryKey: undefined,
        orderBy: '`user--id`',
        partitionBy,
        columns: [
          { name: 'user--id', type: 'UInt64' },
          { name: 'ts', type: 'DateTime' },
        ],
        settings: {},
        indexes: [],
        projections: [],
      })

    expect(live('(toYYYYMM(ts), `user--id` % 4)')).toBeNull()
    expect(live('(toYYYYMM(ts), `user--id` % 8)')?.reasonCodes).toEqual(['partition_by_mismatch'])
  })
})

function compareColumn(expected: ColumnDefinition, actual: ColumnDefinition, resolveType?: (type: string) => string) {
  return compareTableShape(table({
    database: 'app',
    name: 'events',
    engine: 'MergeTree()',
    columns: [expected],
    orderBy: [],
  }), {
    engine: 'MergeTree()',
    columns: [actual],
    settings: {},
    indexes: [],
    projections: [],
  }, undefined, undefined, resolveType)
}

describe('@chkit/cli drift comparer with Nested columns', () => {
  const nested = { name: 'n', type: 'Nested(x UInt32, y Nullable(String))' }
  const x = { name: 'n.x', type: 'Array(UInt32)' }
  const y = { name: 'n.y', type: 'Array(Nullable(String))' }

  function compareNested(expected: ColumnDefinition, actual: ColumnDefinition[]) {
    const id = { name: 'id', type: 'UInt64' }
    return compareTableShape(table({
      database: 'app', name: 'events', engine: 'MergeTree()', columns: [id, expected], orderBy: ['id'],
    }), {
      engine: 'MergeTree()', orderBy: '(id)', columns: [id, ...actual], settings: {}, indexes: [], projections: [],
    })
  }

  test('compares flattened leaves with the declared comment, codec and default', () => {
    const metadata = { comment: 'nested', codec: parseCodec('ZSTD(3)'), defaultKind: 'DEFAULT' } as const
    expect(compareNested({ ...nested, ...metadata, default: { expression: '[]' } }, [
      { ...x, ...metadata, default: '[]' },
      { ...y, ...metadata, default: '[]' },
    ])).toBeNull()
  })

  test('compares a whole Nested column as declared', () => {
    expect(compareNested(nested, [nested])).toBeNull()
    expect(compareNested(nested, [{ ...nested, type: 'Nested(x UInt64, y Nullable(String))' }])?.changedColumns).toEqual(['n'])
    expect(compareNested(nested, [nested, x])?.extraColumns).toEqual(['n.x'])
  })

  test('reports changes to individual leaves and a fully missing parent', () => {
    expect(compareNested(nested, [{ ...x, type: 'Array(UInt64)' }, { name: 'n.w', type: 'Array(String)' }])).toMatchObject({
      changedColumns: ['n.x'], extraColumns: ['n.w'], missingColumns: ['n.y'],
    })
    expect(compareNested(nested, [])?.missingColumns).toEqual(['n'])
  })

  test.each([
    ['Nested(z Nested(a UInt8, b String))', 'n.z', 'Array(Nested(a UInt8, b String))'],
    ['Nested(d Decimal(10,2))', 'n.d', 'Array(Decimal(10, 2))'],
    ['Nested(`z z` String)', 'n.z z', 'Array(String)'],
  ])('compares %s with its live leaf', (type, name, liveType) => {
    expect(compareNested({ ...nested, type }, [{ name, type: liveType }])).toBeNull()
  })

  test('reports a changed leaf comment', () => {
    expect(compareNested({ ...nested, comment: 'nested' }, [{ ...x, comment: 'other' }, { ...y, comment: 'nested' }])?.changedColumns).toEqual(['n.x'])
  })

  // Declared columns whose leaves share a name, and what ClickHouse 26.3 stores for them.
  const n = { name: 'n', type: 'Nested(x UInt8)' }
  const plain = { name: 'n.x', type: 'String' }
  const tag = { name: 'n.tag', type: 'String' }
  const outer = { name: 'n', type: 'Nested(p UInt8, r UInt8)' }
  const inner = { name: 'n.p', type: 'Nested(q UInt16)' }
  const p = { name: 'n.p', type: 'Array(UInt8)' }
  const r = { name: 'n.r', type: 'Array(UInt8)' }
  const q = { name: 'n.p.q', type: 'Array(UInt16)' }
  test.each<[string, ColumnDefinition[], ColumnDefinition[], object | null]>([
    ['a column declared with a leaf name replaces the leaf', [n, plain], [plain], null],
    ['in either order', [plain, n], [plain], null],
    ['a dotted column that is no leaf', [n, tag], [tag], { missing: ['n'], extra: [], changed: [] }],
    ['a leaf with the name of another Nested column', [inner, outer], [q, p, r], null],
    ['the first of two leaves with the same name', [{ name: 'n', type: 'Nested(`p.q` UInt8)' }, inner], [{ ...q, type: 'Array(UInt8)' }], null],
  ])('follows ClickHouse when names collide: %s', (_name, declared, live, expected) => {
    const detail = compareTableShape(table({
      database: 'app', name: 'events', engine: 'MergeTree()', orderBy: ['id'], columns: [{ name: 'id', type: 'UInt64' }, ...declared],
    }), {
      engine: 'MergeTree()', orderBy: '(id)', columns: [{ name: 'id', type: 'UInt64' }, ...live], settings: {}, indexes: [], projections: [],
    })
    expect(detail && { missing: detail.missingColumns, extra: detail.extraColumns, changed: detail.changedColumns }).toEqual(expected)
  })

  test('keeps unreadable Nested types whole even if a dotted live column exists', () => {
    expect(compareNested({ ...nested, type: 'Nested()' }, [x])).toMatchObject({
      missingColumns: ['n'], extraColumns: ['n.x'], changedColumns: [],
    })
  })
})

describe('@chkit/cli drift comparer with quoted identifiers', () => {
  const expected = table({
    database: 'app',
    name: 'events',
    engine: 'MergeTree()',
    columns: [
      { name: 'id', type: 'UInt64' },
      { name: 'a b', type: 'String' },
      { name: 'c`d', type: 'String' },
      { name: 'e,f)', type: 'UInt8' },
    ],
    primaryKey: ['id', 'a b'],
    orderBy: ['id', 'a b', 'c`d', 'e,f)'],
  })

  function actualShape(orderBy: string) {
    return {
      engine: 'MergeTree',
      primaryKey: '(id, `a b`)',
      orderBy,
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'a b', type: 'String' },
        { name: 'c`d', type: 'String' },
        { name: 'e,f)', type: 'UInt8' },
      ],
      settings: {},
      indexes: [],
      projections: [],
    }
  }

  test('reports no drift when ClickHouse quotes and escapes key columns', () => {
    expect(compareTableShape(expected, actualShape('(id, `a b`, `c\\`d`, `e,f)`)'))).toBeNull()
  })

  test('still reports order_by_mismatch when the key really differs', () => {
    const result = compareTableShape(expected, actualShape('(id, `a b`, `e,f)`, `c\\`d`)'))
    expect(result?.reasonCodes).toEqual(['order_by_mismatch'])
  })
})

describe('@chkit/cli drift comparer: a quoted key column holding a comma or space (#558)', () => {
  const columns = [
    { name: 'id', type: 'UInt64' },
    { name: 'a', type: 'String' },
    { name: 'b', type: 'String' },
    { name: 'a, b', type: 'String' },
    { name: 'a b', type: 'String' },
    { name: 'ab', type: 'String' },
  ]
  const expected = (orderBy: string[]) =>
    table({ database: 'app', name: 'events', engine: 'MergeTree()', columns, orderBy })
  // What system.tables reports; primary_key is the sorting key here.
  const actual = (key: string) => ({
    engine: 'MergeTree',
    primaryKey: key,
    orderBy: key,
    columns,
    settings: {},
    indexes: [],
    projections: [],
  })

  test('columns a, b against one column named `a, b` drift', () => {
    expect(compareTableShape(expected(['id', 'a', 'b']), actual('id, `a, b`'))?.reasonCodes).toEqual([
      'primary_key_mismatch',
      'order_by_mismatch',
    ])
    expect(compareTableShape(expected(['id', 'a, b']), actual('id, a, b'))?.reasonCodes).toEqual([
      'primary_key_mismatch',
      'order_by_mismatch',
    ])
  })

  test('a column named `a b` against a column named ab drifts', () => {
    expect(compareTableShape(expected(['id', 'a b']), actual('id, ab'))?.reasonCodes).toEqual([
      'primary_key_mismatch',
      'order_by_mismatch',
    ])
  })

  test('the key as ClickHouse reports it reads clean, with or without a canonicalizer', () => {
    const schema = expected(['id', 'a, b', 'a b', 'cityHash64(a,b)'])
    const live = actual('id, `a, b`, `a b`, cityHash64(a, b)')
    expect(compareTableShape(schema, live)).toBeNull()
    const canonicalizer: SqlCanonicalizer = { expression: (fragment) => fragment, query: () => null }
    expect(compareTableShape(schema, live, canonicalizer)).toBeNull()
  })

  test('key bindings survive formatter rewrites and cannot collide with a real column', () => {
    const formatter = {
      expression: (sql: string) => sql.replaceAll('`', '')
        .replace(/(\w+) BETWEEN 1 AND 5/, '($1 >= 1) AND ($1 <= 5)')
        .replace('isNotNull(id)', 'id IS NOT NULL'),
      query: () => null,
    }
    for (const [input, stored] of [
      ['if(`true` BETWEEN 1 AND 5, 1, 0)', 'if((`true` >= 1) AND (`true` <= 5), 1, 0)'],
      ['if(isNotNull(id), `true`, 0)', 'if(id IS NOT NULL, `true`, 0)'],
    ] as const) {
      const schema = expected([input])
      expect(compareTableShape(schema, actual(stored), formatter)).toBeNull()
      for (const replacement of ['true', '__chkit_true', '"__chkit_true"', '`__chkit_\\x74rue`']) {
        expect(compareTableShape(schema, actual(stored.replaceAll('`true`', replacement)), formatter)?.orderByMismatch).toBe(true)
      }
    }
  })

  test('unique key comparisons retain the server’s bare name spelling', () => {
    const schema = { ...expected(['id']), uniqueKey: ['true'] }
    expect(compareTableShape(schema, { ...actual('id'), uniqueKey: '(true)' })).toBeNull()
  })

  test('a column named null drifts against the NULL literal but a qualified null is a name', () => {
    expect(compareTableShape(expected(['id', 'if(`null` = 1, id, 0)']), actual('id, if(NULL = 1, id, 0)'))?.reasonCodes).toEqual([
      'primary_key_mismatch',
      'order_by_mismatch',
    ])
    // A null after a dot is the null map of a Nullable column, which ClickHouse quotes.
    expect(compareTableShape(expected(['id', 'if(a.null, 0, 1)']), actual('id, if(a.`null`, 0, 1)'))).toBeNull()
  })

  test.each(['true', 'false', 'inf', 'infinity', 'nan'])('a column named %s stays distinct when formatting drops quotes', name => {
    const key = (args: string) => `cityHash64(id, ${args})`
    const column = `\`${name}\``
    const formatter = { expression: (sql: string) => sql.replaceAll('`', ''), query: () => null }
    for (const [a, b] of [[column, name], [name, column], [`${column}, ${name}`, `${name}, ${column}`]] as const) {
      const schema = { ...expected([key(a)]), sampleBy: key(a), partitionBy: key(a) }
      const live = (value: string) => ({ ...actual(key(value)), sampleBy: key(value), partitionBy: key(value) })
      expect(compareTableShape(schema, live(a), formatter)).toBeNull()
      expect(compareTableShape(schema, live(b), formatter)?.reasonCodes).toEqual([
        'primary_key_mismatch', 'order_by_mismatch', 'sample_by_mismatch', 'partition_by_mismatch',
      ])
    }
  })

  test('an expression split across entries or spaced differently reads clean', () => {
    expect(compareTableShape(expected(['id', 'cityHash64(a', 'b)']), actual('id, cityHash64(a, b)'))).toBeNull()
    expect(compareTableShape(expected(['id', 'toStartOfHour( id )']), actual('(id, toStartOfHour(id))'))).toBeNull()
  })
})

describe('@chkit/cli drift comparer with column expressions', () => {
  const compareColumn = (expected: ColumnDefinition, actual: ColumnDefinition) =>
    compareTableShape(
      table({
        database: 'app',
        name: 'events',
        engine: 'MergeTree()',
        columns: [{ name: 'id', type: 'UInt32' }, expected],
        primaryKey: ['id'],
        orderBy: ['id'],
      }),
      {
        engine: 'MergeTree()',
        primaryKey: 'id',
        orderBy: 'id',
        columns: [{ name: 'id', type: 'UInt32' }, actual],
        settings: {},
        indexes: [],
        projections: [],
      }
    )

  test('an unlexable default is compared instead of throwing', () => {
    const msg: ColumnDefinition = { name: 'msg', type: 'String', default: 'fn:concat(a)' }
    expect(compareColumn({ ...msg, default: 'fn:concat(a' }, msg)?.changedColumns).toEqual(['msg'])
  })

  test('defaultValueOfTypeName matches an expressionless column only when EPHEMERAL', () => {
    const raw: ColumnDefinition = { name: 'raw', type: 'Int64', defaultKind: 'EPHEMERAL' }
    for (const literal of ['Int64', 'BIGINT']) {
      expect(compareColumn({ ...raw, default: `fn:defaultValueOfTypeName( '${literal}' )` }, raw)).toBeNull()
    }
    const zero: ColumnDefinition = { name: 'zero', type: 'Int64', defaultKind: 'MATERIALIZED' }
    expect(compareColumn({ ...zero, default: "fn:defaultValueOfTypeName('Int64')" }, zero)?.changedColumns).toEqual(['zero'])
  })
})

describe('@chkit/cli drift SQL canonicalization (#195)', () => {
  // Stand-in for ClickHouse's formatter: collapse whitespace and space after
  // commas, so `cityHash64(a,b)` and `cityHash64(a, b)` share a canonical form.
  const fakeClickHouseFormat = (fragment: string): string =>
    fragment.replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim()
  const canonicalizer: SqlCanonicalizer = {
    expression: fakeClickHouseFormat,
    query: fakeClickHouseFormat,
  }

  const withSkipIndex = (expression: string) => ({
    database: 'app',
    name: 'events',
    engine: 'MergeTree()',
    columns: [
      { name: 'a', type: 'String' },
      { name: 'b', type: 'String' },
    ],
    primaryKey: ['a'] as string[],
    orderBy: ['a'] as string[],
    indexes: [{ name: 'i', expression, type: 'minmax' as const, granularity: 1 }],
  })

  test('a skip-index expression that differs only in comma spacing reads clean', () => {
    const expected = table(withSkipIndex('cityHash64(a,b)'))
    const actual = {
      engine: 'MergeTree()',
      primaryKey: '(a)',
      orderBy: '(a)',
      columns: [
        { name: 'a', type: 'String' },
        { name: 'b', type: 'String' },
      ],
      settings: {},
      // What ClickHouse actually stores for `cityHash64(a,b)`.
      indexes: [{ name: 'i', expression: 'cityHash64(a, b)', type: 'minmax' as const, granularity: 1 }],
      projections: [],
    }

    // Without the canonicalizer the spacing reads as drift (today's behavior)...
    expect(compareTableShape(expected, actual)?.reasonCodes).toContain('index_mismatch')
    // ...with it, the two are recognized as equal.
    expect(compareTableShape(expected, actual, canonicalizer)).toBeNull()
  })

  test('a genuinely different index expression still drifts under canonicalization', () => {
    const expected = table(withSkipIndex('cityHash64(a,b)'))
    const actual = {
      engine: 'MergeTree()',
      primaryKey: '(a)',
      orderBy: '(a)',
      columns: [
        { name: 'a', type: 'String' },
        { name: 'b', type: 'String' },
      ],
      settings: {},
      indexes: [{ name: 'i', expression: 'sipHash64(a, b)', type: 'minmax' as const, granularity: 1 }],
      projections: [],
    }

    expect(compareTableShape(expected, actual, canonicalizer)?.reasonCodes).toContain('index_mismatch')
  })

  test('collectTableSqlFragments gathers indexes, ttl, clause elements and both projection forms', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'a', type: 'String' },
        { name: 'b', type: 'String' },
        { name: 'ts', type: 'DateTime' },
      ],
      primaryKey: ['a'],
      orderBy: ['a', 'b'],
      partitionBy: 'toYYYYMM(ts)',
      ttl: "ts + INTERVAL 2 DAY DELETE WHERE a = '\\xFF'",
      indexes: [{ name: 'i', expression: 'cityHash64(a,b)', type: 'minmax', granularity: 1 }],
      projections: [
        { name: 'p_sel', query: 'SELECT a, count(*) GROUP BY a' },
        { name: 'p_idx', index: 'b, length(a)*2+1', type: 'basic' },
      ],
    })
    const actual = {
      engine: 'MergeTree()',
      primaryKey: undefined,
      orderBy: '(a, b)',
      columns: [
        { name: 'a', type: 'String' },
        { name: 'b', type: 'String' },
        { name: 'ts', type: 'DateTime' },
      ],
      settings: {},
      indexes: [{ name: 'i', expression: 'cityHash64(a, b)', type: 'minmax' as const, granularity: 1 }],
      partitionBy: 'toYYYYMM(ts)',
      ttl: "ts + toIntervalDay(2) WHERE a = '\\xFF'",
      projections: [
        { name: 'p_sel', query: 'SELECT a, count() GROUP BY a' },
        { name: 'p_idx', index: '(b, (length(a) * 2) + 1)', type: 'basic' as const },
      ],
    }

    const { expressions, queries } = collectTableSqlFragments(expected, actual)
    expect(expressions).toContain('cityHash64(a,b)')
    expect(expressions).toContain('cityHash64(a, b)')
    expect(expressions).toContain('toYYYYMM(ts)')
    expect(expressions).toContain('a')
    expect(expressions).toContain('b')
    expect(expressions).toContain('(b, length(a)*2+1)')
    expect(expressions).toContain('(b, (length(a) * 2) + 1)')
    const source = "ALTER TABLE t MODIFY TTL ts + INTERVAL 2 DAY DELETE WHERE a = '\\xFF'"
    const stored = "ALTER TABLE t MODIFY TTL ts + toIntervalDay(2) WHERE a = '\\xFF'"
    expect(expressions).not.toContain(expected.ttl)
    expect(queries).toEqual([
      source, stored,
      'SELECT a, count(*) GROUP BY a', 'SELECT a, count() GROUP BY a',
    ])
    const formatter = { ...canonicalizer, query: (sql: string) => sql === source ? stored : sql }
    expect(compareTableShape(expected, actual, formatter)?.ttlMismatch ?? false).toBe(false)
  })
  test('ClickHouse 24.3 receives the straight quotes used by table DDL', () => {
    const columns = [{ name: 'id', type: 'UInt64' }, { name: 's', type: 'String' }, { name: 'ts', type: 'DateTime' }]
    const fields = (literal: string) => ({
      ttl: `ts + toIntervalDay(1) WHERE s = ${literal}`,
      indexes: [{ name: 'ik', type: 'minmax' as const, expression: `s = ${literal}`, granularity: 1 }],
      constraints: [{ name: 'ck', check: `s != ${literal}` }],
      projections: [{ name: 'p', query: `SELECT id, s = ${literal} AS matched ORDER BY id` }],
    })
    const expected = table({
      database: 'app', name: 't', columns, engine: 'MergeTree()', orderBy: ['id'], ...fields('‘A  B’'),
    })
    const live = { columns, engine: 'MergeTree', orderBy: 'id', settings: {}, ...fields("'A  B'") }
    const { expressions, queries } = collectTableSqlFragments(expected, live)
    const format = (sql: string) => {
      expect(sql).not.toContain('‘')
      return sql
    }
    expect([...expressions, ...queries].join(' ')).not.toContain('‘')
    const changed = { ...live, ...fields("'A B'") }
    for (const formatter of [{ expression: format, query: format }, undefined]) {
      expect(compareTableShape(expected, live, formatter)).toBeNull()
      expect(compareTableShape(expected, changed, formatter)?.reasonCodes.sort())
        .toEqual(['constraint_mismatch', 'index_mismatch', 'projection_mismatch', 'ttl_mismatch'])
    }
  })

  test('key columns reach the canonicalizer still quoted', () => {
    // Like ClickHouse, an unquoted `user--a` parses as `user` plus a comment, so
    // two different names would canonicalize to the same thing.
    const commentAwareFormat: SqlCanonicalizer = {
      expression: (fragment) =>
        fragment.startsWith('`') ? fragment : fragment.replace(/--.*$/, '').trim(),
      query: (fragment) => fragment,
    }
    const columns = [
      { name: 'id', type: 'UInt64' },
      { name: 'user--a', type: 'String' },
      { name: 'user--b', type: 'String' },
    ]
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns,
      primaryKey: ['id'],
      orderBy: ['id', 'user--a'],
    })
    const actual = (orderBy: string) => ({
      engine: 'MergeTree',
      primaryKey: '(id)',
      orderBy,
      columns,
      settings: {},
      indexes: [],
      projections: [],
    })

    expect(collectTableSqlFragments(expected, actual('(id, `user--a`)')).expressions).toContain(
      '`user--a`'
    )
    expect(compareTableShape(expected, actual('(id, `user--a`)'), commentAwareFormat)).toBeNull()
    expect(
      compareTableShape(expected, actual('(id, `user--b`)'), commentAwareFormat)?.reasonCodes
    ).toEqual(['order_by_mismatch'])
  })
})

describe('@chkit/cli drift: vector indexes, raw indexes and constraints (#278)', () => {
  // Stand-in for ClickHouse's formatter on the shapes used below: it adds the
  // parentheses ClickHouse stores around `IN` and arithmetic.
  const formatted: Record<string, string> = {
    "s IN ('a','b') AND (id+1)*2 > 0": "(s IN ('a', 'b')) AND (((id + 1) * 2) > 0)",
    'sparse_grams(3,100, 512,1,3,0)': 'sparse_grams(3, 100, 512, 1, 3, 0)',
  }
  const canonicalizer: SqlCanonicalizer = {
    expression: (fragment) => formatted[fragment] ?? fragment,
    query: (fragment) => fragment,
  }
  const vector = {
    name: 'e', expression: 'embedding', type: 'vector_similarity' as const,
    method: 'hnsw' as const, distanceFunction: 'cosineDistance' as const, dimensions: 4,
  }
  const rawSparse = { name: 'sg', expression: 's', type: 'raw' as const, rawType: 'sparse_grams(3,100, 512,1,3,0)', granularity: 1 }
  const expected = (overrides: Partial<TableInput> = {}) => table({
    database: 'app',
    name: 'vectors',
    engine: 'MergeTree()',
    columns: [
      { name: 'id', type: 'UInt64' },
      { name: 's', type: 'String' },
      { name: 'embedding', type: 'Array(Float32)' },
    ],
    orderBy: ['id'],
    indexes: [vector, rawSparse],
    constraints: [
      { name: 'dimension', check: 'length(embedding) = 4' },
      { name: 'c3', check: "s IN ('a','b') AND (id+1)*2 > 0" },
    ],
    ...overrides,
  })
  const liveVector = { ...vector, granularity: 100_000_000 }
  const liveSparse = { ...rawSparse, rawType: 'sparse_grams(3, 100, 512, 1, 3, 0)' }
  const liveDimension = { name: 'dimension', check: 'length(embedding) = 4' }
  const liveC3 = { name: 'c3', check: "(s IN ('a', 'b')) AND (((id + 1) * 2) > 0)" }
  const actual = (overrides: { indexes?: SkipIndexDefinition[]; constraints?: TableConstraintDefinition[] } = {}) => ({
    engine: 'MergeTree',
    primaryKey: undefined,
    orderBy: 'id',
    columns: [
      { name: 'id', type: 'UInt64' },
      { name: 's', type: 'String' },
      { name: 'embedding', type: 'Array(Float32)' },
    ],
    settings: {},
    indexes: overrides.indexes ?? [liveVector, liveSparse],
    projections: [],
    constraints: overrides.constraints ?? [liveDimension, liveC3],
  })

  test('what ClickHouse echoes back reads clean', () => {
    expect(compareTableShape(expected(), actual(), canonicalizer)).toBeNull()
  })

  test('every fragment the comparison canonicalizes is collected', () => {
    const { expressions } = collectTableSqlFragments(expected(), actual())
    expect(expressions).toContain("s IN ('a','b') AND (id+1)*2 > 0")
    expect(expressions).toContain('sparse_grams(3,100, 512,1,3,0)')
  })

  test('a missing, extra or changed constraint drifts', () => {
    const missing = compareTableShape(expected(), actual({ constraints: [liveDimension] }), canonicalizer)
    expect(missing?.reasonCodes).toEqual(['constraint_mismatch'])
    expect(missing?.constraintDiffs).toEqual(['c3'])

    const extra = compareTableShape(expected({ constraints: [] }), actual(), canonicalizer)
    expect(extra?.constraintDiffs).toEqual(['c3', 'dimension'])

    const kind = compareTableShape(
      expected(),
      actual({ constraints: [{ name: 'dimension', assume: 'length(embedding) = 4' }, liveC3] }),
      canonicalizer
    )
    expect(kind?.constraintDiffs).toEqual(['dimension'])
  })

  test('a changed vector index or granularity drifts', () => {
    const changed = compareTableShape(
      expected(),
      actual({ indexes: [{ ...liveVector, distanceFunction: 'L2Distance' }, liveSparse] }),
      canonicalizer
    )
    expect(changed?.indexDiffs).toEqual(['e'])

    const granularity = compareTableShape(expected(), actual({ indexes: [{ ...liveVector, granularity: 1 }, liveSparse] }), canonicalizer)
    expect(granularity?.indexDiffs).toEqual(['e'])
  })

  test('a structured index matches the same type written raw', () => {
    const raw = { name: 'e', expression: 'embedding', type: 'raw' as const, rawType: "vector_similarity('hnsw', 'cosineDistance', 4)", granularity: 100_000_000 }
    expect(compareTableShape(expected({ indexes: [raw, rawSparse] }), actual(), canonicalizer)).toBeNull()
  })
})

describe('@chkit/cli drift: view and materialized view queries (#382)', () => {
  // Stand-in for ClickHouse's formatter: spaces after commas, `!=` spaced.
  const format = (fragment: string): string =>
    fragment.replace(/\s*,\s*/g, ', ').replace(/\s*!=\s*/g, ' != ').trim()
  const canonicalizer: SqlCanonicalizer = { expression: format, query: format }
  const dailyRevenue = view({
    database: 'app',
    name: 'daily_revenue',
    as: 'SELECT day,sum(amount) AS revenue FROM orders GROUP BY day',
  })
  const ordersMv = materializedView({
    database: 'app',
    name: 'orders_mv',
    to: { database: 'app', name: 'orders_by_day' },
    as: "SELECT day, amount FROM orders WHERE status!='Refunded'",
  })

  test('a query ClickHouse reformatted and qualified with the session database reads clean', () => {
    const live = { query: 'SELECT day, sum(amount) AS revenue FROM app.orders GROUP BY day' }
    expect(compareViewShape(dailyRevenue, live, 'app', canonicalizer)).toEqual([])
  })

  test('quoted whitespace survives query collection and comparison', () => {
    const expected = { ...dailyRevenue, as: 'SELECT  $$A  B$$ AS s' }
    const live = { query: 'SELECT $$A B$$ AS s' }
    expect(collectViewSqlQueries(expected, live)).toEqual(['SELECT $$A  B$$ AS s', live.query])
    expect(compareViewShape(expected, live, 'app', canonicalizer)).toMatchObject([{ code: 'query_mismatch' }])
  })

  test('a formatter that rejects curly quotes still sees a changed live view', () => {
    const expected = { ...dailyRevenue, as: 'SELECT ‘A  B’ AS label' }
    const live = { query: "SELECT 'A  B' AS label" }
    const formatter = { expression: format, query: (sql: string) => sql.includes('‘') ? null : sql }
    expect(collectViewSqlQueries(expected, live)).toEqual([live.query, live.query])
    expect(compareViewShape(expected, live, 'app', formatter)).toEqual([])
    expect(compareViewShape(expected, { query: "SELECT 'A  C' AS label" }, 'app', formatter))
      .toMatchObject([{ code: 'query_mismatch' }])
  })

  test('a qualifier for another database is kept, so a changed source database drifts', () => {
    const live = { query: 'SELECT day, sum(amount) AS revenue FROM other.orders GROUP BY day' }
    expect(compareViewShape(dailyRevenue, live, 'app', canonicalizer)).toEqual([
      {
        code: 'query_mismatch',
        object: 'app.daily_revenue',
        expected: 'SELECT day, sum(amount) AS revenue FROM orders GROUP BY day',
        actual: 'SELECT day, sum(amount) AS revenue FROM other.orders GROUP BY day',
      },
    ])
  })

  test('a materialized view with an extra WHERE condition drifts', () => {
    const live = {
      query: "SELECT day, amount FROM app.orders WHERE status != 'Refunded' AND amount > 0",
      to: { database: 'app', name: 'orders_by_day' },
    }
    expect(compareViewShape(ordersMv, live, 'app', canonicalizer)).toMatchObject([
      { code: 'query_mismatch', object: 'app.orders_mv' },
    ])
  })

  test('a materialized view writing to another target drifts', () => {
    const live = {
      query: "SELECT day, amount FROM app.orders WHERE status != 'Refunded'",
      to: { database: 'app', name: 'orders_by_week' },
    }
    expect(compareViewShape(ordersMv, live, 'app', canonicalizer)).toEqual([
      {
        code: 'target_mismatch',
        object: 'app.orders_mv',
        expected: 'app.orders_by_day',
        actual: 'app.orders_by_week',
      },
    ])
  })

  test('a query that cannot be formatted is not compared', () => {
    const live = { query: 'SELECT something else entirely' }
    expect(compareViewShape(dailyRevenue, live, 'app')).toEqual([])
    const unformattable: SqlCanonicalizer = { expression: format, query: () => null }
    expect(compareViewShape(dailyRevenue, live, 'app', unformattable)).toEqual([])
  })

  test('a query in which ClickHouse hid a secret is not compared', () => {
    const remoteView = view({
      database: 'app',
      name: 'remote_one',
      as: "SELECT * FROM remote('127.0.0.1', system.one, 'default', 'chkit-ci')",
    })
    const live = { query: "SELECT * FROM remote('127.0.0.1', system.one, 'default', '[HIDDEN]')" }
    expect(collectViewSqlQueries(remoteView, live)).toEqual([])
    expect(compareViewShape(remoteView, live, 'app', canonicalizer)).toEqual([])
  })

  test('a materialized view recreated with an inner table drifts', () => {
    const live = { query: "SELECT day, amount FROM app.orders WHERE status != 'Refunded'" }
    expect(compareViewShape(ordersMv, live, 'app', canonicalizer)).toEqual([
      { code: 'target_mismatch', object: 'app.orders_mv', expected: 'app.orders_by_day', actual: '' },
    ])
  })

  test('only a database qualifier in front of a name is removed', () => {
    const expected = view({ database: 'app', name: 'v', as: "SELECT app, 'app.x', t.app.c FROM `app`.t" })
    const live = { query: "SELECT app, 'app.x', t.app.c FROM t" }
    expect(compareViewShape(expected, live, 'app', canonicalizer)).toEqual([])
  })

  test('the session database qualifier ClickHouse adds to a dictionary name is removed', () => {
    const expected = view({
      database: 'app',
      name: 'v',
      as: "SELECT id, dictGet('users', 'name', id) AS n, dictHas('users', id) AS h FROM t",
    })
    const live = { query: "SELECT id, dictGet('app.users', 'name', id) AS n, dictHas('app.users', id) AS h FROM app.t" }
    expect(compareViewShape(expected, live, 'app', canonicalizer)).toEqual([])
    const elsewhere = { query: "SELECT id, dictGet('other.users', 'name', id) AS n, dictHas('app.users', id) AS h FROM t" }
    expect(compareViewShape(expected, elsewhere, 'app', canonicalizer)).toMatchObject([{ code: 'query_mismatch' }])
  })

  test('named shape diffs are ordered by code point, not UTF-16 units', () => {
    const high = '\u{1F600}'
    const privateUse = '\uE000'
    const expected = new Map([
      [high, 'a'],
      [privateUse, 'b'],
    ])
    const actual = new Map([
      [high, 'c'],
      [privateUse, 'd'],
    ])

    // A bare sort() compares UTF-16 units and puts the surrogate pair first;
    // Python's str order, and everything else in drift, puts U+E000 first.
    expect(diffNamedShapeMaps(expected, actual)).toEqual([privateUse, high])
  })

  test('setting diffs are ordered by code point, not UTF-16 units (#703)', () => {
    const high = 'a\u{1F600}'
    const fullwidth = 'a\uFF5E'
    expect(diffSettings({ [high]: 1, [fullwidth]: 1 }, { [high]: 2, [fullwidth]: 2 })).toEqual([fullwidth, high])
  })
})

describe('@chkit/cli drift: dictionary SOURCE (#492)', () => {
  // Without a canonicalizer, compareDictionaryShape compares only SOURCE.
  const compare = (expected: DictionaryDefinition, actual: { createQuery: string }) =>
    compareDictionaryShape(expected, collectDictionarySqlQueries(expected, actual))
  const withSource = (source: string) =>
    dictionary({
      database: 'app',
      name: 'rates',
      attributes: [{ name: 'id', type: 'UInt64' }],
      primaryKey: ['id'],
      source,
      layout: 'FLAT()',
      lifetime: '0',
    })
  const live = (source: string) => ({
    createQuery: `CREATE DICTIONARY app.rates (\`id\` UInt64) PRIMARY KEY id SOURCE(${source}) LIFETIME(MIN 0 MAX 0) LAYOUT(FLAT())`,
  })
  const http = withSource(
    "http(url 'https://u:url-secret@example.com/a.tsv' format 'TSV' credentials(user 'u' password 'pw-secret') headers(header(name 'X-Token' value 'tok-secret')))"
  )
  const mongo = withSource("mongodb(uri 'mongodb://u:uri-secret@h:27017/db' collection 'c')")

  test('values that ClickHouse 26.3 and later versions hide read clean, in any case and spacing', () => {
    const stored26 =
      "HTTP(URL 'https://u:url-secret@example.com/a.tsv' FORMAT 'TSV' CREDENTIALS (USER 'u' PASSWORD '[HIDDEN]') HEADERS ('[HIDDEN]'))"
    const storedLater =
      "HTTP(URL 'https://[HIDDEN]@example.com/a.tsv' FORMAT 'TSV' CREDENTIALS (USER 'u' PASSWORD '[HIDDEN]') HEADERS ('[HIDDEN]'))"
    expect(compare(http, live(stored26))).toEqual([])
    expect(compare(http, live(storedLater))).toEqual([])
    expect(compare(mongo, live("MONGODB(URI 'mongodb://u:[HIDDEN]@h:27017/db' COLLECTION 'c')"))).toEqual([])
    expect(compare(mongo, live("MONGODB(URI 'mongodb://[HIDDEN]@h:27017/db' COLLECTION 'c')"))).toEqual([])
  })

  test('a changed URL drifts, and expected shows no schema secret', () => {
    const changed = live(
      "HTTP(URL 'https://u:url-secret@example.com/b.tsv' FORMAT 'TSV' CREDENTIALS (USER 'u' PASSWORD '[HIDDEN]') HEADERS ('[HIDDEN]'))"
    )
    expect(compare(http, changed)).toEqual([
      {
        code: 'source_mismatch',
        object: 'app.rates',
        expected:
          "HTTP(URL 'https://[HIDDEN]@example.com/a.tsv' FORMAT 'TSV' CREDENTIALS (USER 'u' PASSWORD '[HIDDEN]') HEADERS ('[HIDDEN]'))",
        actual:
          "HTTP(URL 'https://[HIDDEN]@example.com/b.tsv' FORMAT 'TSV' CREDENTIALS (USER 'u' PASSWORD '[HIDDEN]') HEADERS ('[HIDDEN]'))",
      },
    ])
  })

  test('a source in which ClickHouse hid a value no rule explains is not compared', () => {
    const clickhouse = withSource("CLICKHOUSE(TABLE 'users' NAMED_SECRET 'x')")
    expect(compare(clickhouse, live("CLICKHOUSE(TABLE 'users_v2' NAMED_SECRET '[HIDDEN]')"))).toEqual([])
  })

  test('the values of every secret key are hidden, also those ClickHouse 26.3 stores in clear', () => {
    const odbc = withSource("odbc(connection_string 'DSN=x;UID=u;PWD=odbc-secret' table 't')")
    expect(compare(odbc, live("ODBC(CONNECTION_STRING 'DSN=x;UID=u;PWD=odbc-secret' TABLE 't2')"))).toEqual([
      {
        code: 'source_mismatch',
        object: 'app.rates',
        expected: "ODBC(CONNECTION_STRING '[HIDDEN]' TABLE 't')",
        actual: "ODBC(CONNECTION_STRING '[HIDDEN]' TABLE 't2')",
      },
    ])
    const mysql = withSource("mysql(user 'u' password 'pw' ssl_key_passphrase 'kp-secret' table 't')")
    const stored = "MYSQL(USER 'u' PASSWORD '[HIDDEN]' SSL_KEY_PASSPHRASE 'kp-secret' TABLE 't')"
    expect(compare(mysql, live(stored))).toEqual([])
  })

  test('a value that is a function call is not compared, because ClickHouse stores its result', () => {
    const current = withSource("clickhouse(db currentDatabase() table 'users' user 'default' password 'pw-secret')")
    const stored = "CLICKHOUSE(DB 'default' TABLE 'users_v2' USER 'default' PASSWORD '[HIDDEN]')"
    expect(compare(current, live(stored))).toEqual([])
  })

  test('keys in another order read clean', () => {
    const prices = withSource("clickhouse(table 'prices' db 'v492')")
    expect(compare(prices, live("CLICKHOUSE(DB 'v492' TABLE 'prices')"))).toEqual([])
    expect(compare(prices, live("CLICKHOUSE(DB 'v492' TABLE 'prices_v2')"))).toMatchObject([{ code: 'source_mismatch' }])
  })

  test('the values of secret URL query parameters are hidden', () => {
    const query = '?user=u&password=pw-secret&access_token=tok-secret&%73ig=sig-secret&design=a'
    const hidden = '?user=u&password=[HIDDEN]&access_token=[HIDDEN]&%73ig=[HIDDEN]&design=a'
    const urlSource = withSource(`http(url 'http://h/data${query}' format 'TSV')`)
    expect(compare(urlSource, live(`HTTP(URL 'http://h/data${hidden}' FORMAT 'TSV')`))).toEqual([])
    expect(compare(urlSource, live(`HTTP(URL 'http://h/data2${query}' FORMAT 'TSV')`))).toEqual([
      {
        code: 'source_mismatch',
        object: 'app.rates',
        expected: `HTTP(URL 'http://h/data${hidden}' FORMAT 'TSV')`,
        actual: `HTTP(URL 'http://h/data2${hidden}' FORMAT 'TSV')`,
      },
    ])
  })

  test('a newline, a tab and other escapes in a string compare as ClickHouse stores them', () => {
    const query = withSource("clickhouse(query 'SELECT 1 AS id, ''x'' AS v\nFROM\tsystem.one WHERE s LIKE ''a\\%''')")
    const stored = "CLICKHOUSE(QUERY 'SELECT 1 AS id, \\'x\\' AS v\\nFROM\\tsystem.one WHERE s LIKE \\'a\\\\%\\'')"
    expect(compare(query, live(stored))).toEqual([])
    expect(compare(query, live(stored.replace('system.one', 'system.two')))).toEqual([
      {
        code: 'source_mismatch',
        object: 'app.rates',
        expected: stored,
        actual: stored.replace('system.one', 'system.two'),
      },
    ])
  })

  test('SOURCE compares escaped bytes as UTF-8 only when they form valid sequences', () => {
    const query = (literal: string) => `CLICKHOUSE(QUERY 'SELECT 1 AS id, ''${literal}'' AS v')`
    const values = [
      ['\\xFF', 'FF'], ['\\xff', 'FF'], ['\\xFE', 'FE'], ['\\\\xFF', '5C784646'],
      ['ÿ', 'C3BF'], ['\\xC3\\xBF', 'C3BF'], ['�', 'EFBFBD'], ['\\xEF\\xBF\\xBD', 'EFBFBD'],
    ] as const
    for (const [expected, left] of values) {
      for (const [actual, right] of values) {
        const changes = compare(withSource(query(expected)), live(query(actual)))
        expect(changes.map((change) => change.code)).toEqual(left === right ? [] : ['source_mismatch'])
      }
    }
    expect(compare(withSource(query('\\xZZ')), live(query('\\\\xZZ')))).toEqual([])
  })

  test('SOURCE redacts credentials and secret parameters even with binary bytes in the URL', () => {
    const url = (path: string) => `HTTP(URL 'https://user:fake-password@h/${path}?\\x74oken=fake-token&k=1')`
    const changes = compare(withSource(url('\\xFF')), live(url('ÿ')))
    expect(changes).toEqual([{
      code: 'source_mismatch',
      object: 'app.rates',
      expected: "HTTP(URL 'https://[HIDDEN]@h/\\xFF?token=[HIDDEN]&k=1')",
      actual: "HTTP(URL 'https://[HIDDEN]@h/ÿ?token=[HIDDEN]&k=1')",
    }])
  })

  test('a signed number is a value', () => {
    const replica = withSource("clickhouse(table 'a' priority -1)")
    expect(compare(replica, live("CLICKHOUSE(TABLE 'a' PRIORITY -1)"))).toEqual([])
    expect(compare(replica, live("CLICKHOUSE(TABLE 'b' PRIORITY -1)"))).toMatchObject([{ code: 'source_mismatch' }])
  })

  test('a source with unbalanced parentheses is not compared', () => {
    const extraParen = withSource("CLICKHOUSE(TABLE 'users'))")
    expect(compare(extraParen, live("CLICKHOUSE(TABLE 'users_v2')"))).toEqual([])
  })

  test('a SOURCE( in a quoted name never sends the credentials to the formatter', async () => {
    const source = "HTTP(URL 'https://user:fake-password@host/data?token=fake-token' FORMAT 'TSV')"
    const createQuery = `CREATE DICTIONARY app.rates (\`SOURCE(x)\` UInt64) PRIMARY KEY \`SOURCE(x)\` SOURCE(${source}) LIFETIME(MIN 0 MAX 0) LAYOUT(FLAT())`
    const expected = dictionary({
      database: 'app',
      name: 'rates',
      attributes: [{ name: 'SOURCE(x)', type: 'UInt64' }],
      primaryKey: ['SOURCE(x)'],
      source,
      layout: 'FLAT()',
      lifetime: '0',
    })
    const calls: unknown[][] = []
    const db = {
      listSchemaObjects: async (...args: unknown[]) => {
        calls.push(args)
        return [{ kind: 'dictionary', database: 'app', name: 'rates' }]
      },
      listTableDetails: async (...args: unknown[]) => {
        calls.push(args)
        return []
      },
      query: async (...args: unknown[]) => {
        calls.push(args)
        const sql = String(args[0])
        if (sql.includes("engine = 'Dictionary'")) return [{ database: 'app', name: 'rates', ddl: [1, createQuery] }]
        return sql.includes('formatQuerySingleLineOrNull') ? [{ formatted: [] }] : []
      },
      command: async (...args: unknown[]) => {
        calls.push(args)
      },
    } as unknown as ClickHouseExecutor
    const snapshot: Snapshot = { version: 1, generatedAt: '2026-01-01T00:00:00.000Z', definitions: [expected] }

    const payload = await buildDriftPayload({}, '/tmp/meta', snapshot, undefined, db)

    const formatterCalls = calls.filter((args) => String(args[0]).includes('formatQuerySingleLineOrNull'))
    expect(formatterCalls.length).toBeGreaterThan(0)
    const sent = JSON.stringify(calls)
    const printed = JSON.stringify(payload)
    for (const marker of ['fake-password', 'fake-token', 'user:']) {
      expect(sent).not.toContain(marker)
      expect(printed).not.toContain(marker)
    }
  })
})

describe('@chkit/cli drift comparer on what ClickHouse stores (#466)', () => {
  test('compares a column TTL like a table TTL and reports one the schema lacks', () => {
    const changed = (expected: string | undefined, actual: string | undefined) => compareTableShape(
      table({ database: 'app', name: 'events', columns: [{ name: 's', type: 'String', ttl: expected }], engine: 'MergeTree()', orderBy: [] }),
      { engine: 'MergeTree()', columns: [{ name: 's', type: 'String', ttl: actual }], settings: {}, indexes: [], projections: [] }
    )?.changedColumns ?? []
    expect(changed('ts + INTERVAL 1 DAY /* expiry */', 'ts + INTERVAL 1 DAY')).toEqual([])
    expect(changed(undefined, 'ts')).toEqual(['s'])
    expect(changed('ts', undefined)).toEqual(['s'])
    expect(changed("if(tag = 'A  B', ts, other)", "if(tag = 'A\\x20\\x20B', ts, other)")).toEqual([])
    expect(changed("if(tag = 'A  B', ts, other)", "if(tag = 'A B', ts, other)")).toEqual(['s'])
  })

  test('without a formatter only a single expiry action has an optional DELETE', () => {
    const differs = (expected: string, actual: string) => compareTableShape(
      table({ database: 'app', name: 'events', columns: [], engine: 'MergeTree()', orderBy: [], ttl: expected }),
      { engine: 'MergeTree()', columns: [], settings: {}, indexes: [], projections: [], ttl: actual }
    )?.ttlMismatch ?? false
    expect(differs('ts + INTERVAL 2 DAY delete /* expiry */', 'ts + INTERVAL 2 DAY')).toBe(false)
    const expiry = "if(tag = 'DELETE, WHERE', ts, other)"
    const predicate = "WHERE `DELETE` = 'DELETE WHERE'"
    expect(differs(`${expiry} DELETE ${predicate}`, `${expiry} ${predicate}`)).toBe(false)
    const rules = (label: string) => `ts WHERE label = ${label}, later TO VOLUME 'default'`
    expect(differs(rules("'A  B'"), rules("'A\\x20\\x20B'"))).toBe(false)
    expect(differs(rules("'A\\  B'"), rules("'A\\\\x20\\x20B'"))).toBe(true)
    expect(differs(rules("$$A  B$$"), rules("$$A B$$"))).toBe(true)
    for (const [left, right] of [
      ['ts + INTERVAL 1 DAY DELETE', 'ts + INTERVAL 2 DAY'],
      ['ts DELETE WHERE enabled', 'ts'],
      ["ts WHERE tag = 'DELETE  WHERE'", "ts WHERE tag = 'DELETE WHERE'"],
      ['ts WHERE tag = $$A  B$$', 'ts WHERE tag = $$A B$$'],
      ['ts WHERE tag = $q$A\tB$q$', 'ts WHERE tag = $q$A B$q$'],
      ['ts WHERE tag = ‘A  B’', 'ts WHERE tag = ‘A B’'],
      ['ts WHERE flag = DELETE', 'ts WHERE flag ='],
      ['`ts DELETE`', '`ts`'],
      ['f(ts DELETE)', 'f(ts)'],
      ["ts TO VOLUME 'DELETE'", 'ts'],
      ['ts GROUP BY id SET tag = DELETE', 'ts GROUP BY id SET tag ='],
      // No local rule splitting, even for an equivalent expiry.
      ["ts TO DISK 'a', later DELETE", "ts TO DISK 'a', later"],
      ["ts TO DISK 'a', later", "later, ts TO DISK 'a'"],
    ] as const) expect(differs(left, right)).toBe(true)
  })

  test('only declared aggregate states inherit the server version', async () => {
    for (const version of [0, 1]) {
      const prefix = version ? '1, ' : ''
      const queries: string[] = []
      const resolve = await loadTypeResolver({
        query: async (sql: string) => {
          queries.push(sql)
          return ['AggregateFunction', 'Array', 'Tuple'].map((name) => ({
            name, alias_to: '', case_insensitive: 0,
            state_versions: { uniq: version, groupConcat: version, quantile: version, mappedArrays: 1 },
          }))
        },
      } as unknown as ClickHouseExecutor, [{ columns: [
        { name: 'c', type: `Array(AggregateFunction(${prefix}string_aggOrNullTuple(';'), Tuple(String, String)))` },
      ] }])
      expect(queries).toHaveLength(1)
      expect(queries[0]).toContain('groupConcatState')
      const differs = (type: string, live: string) =>
        compareColumn({ name: 'c', type }, { name: 'c', type: live }, resolve) !== null
      for (const fn of [
        'uniq, UInt64', 'uniqIf, UInt64, UInt8', 'uniqOrNull, UInt64', "groupConcat(';'), String",
        "groupConcatResample('),(', -3, 10, 2), String, Int64",
        "string_aggResampleTuple(';', 0, 10, 1), Tuple(String, String), Tuple(Int64, Int64)",
        'quantileDeterministicIf(0.5), UInt64, UInt64, UInt8', 'quantilesDeterministic(0.2, 0.8), UInt64, UInt64',
      ]) {
        const implicit = `AggregateFunction(${fn})`
        const one = `AggregateFunction(1, ${fn})`
        expect(differs(implicit, implicit)).toBe(version === 1)
        expect(differs(implicit, one)).toBe(version === 0)
        expect(differs(`AggregateFunction(0, ${fn})`, implicit)).toBe(false)
        expect(differs(`AggregateFunction(0, ${fn})`, one)).toBe(true)
        expect(differs(`AggregateFunction(2, ${fn})`, one)).toBe(true)
      }
      for (const fn of [
        'sumMapIf, Array(UInt8), Array(UInt64), UInt8', 'minMap, Tuple(Array(UInt8), Array(UInt64))',
        'maxMap, Array(UInt8), Array(UInt64)', 'sumMapWithOverflow, Array(UInt8), Array(UInt64)',
        'sumMapSimpleState, Array(UInt8), Array(UInt64)', 'sumMapArgMax, Array(UInt8), Array(UInt64), Map(UInt8, UInt8)',
        'sumMapFilteredMap([1, 2]), Map(UInt16, Tuple(Array(UInt8), Array(UInt64)))',
        'sumMappedArraysTuple, Tuple(Array(UInt8), Array(UInt64)), Tuple(Array(UInt8), Array(UInt64))',
      ]) {
        expect(differs(`AggregateFunction(${fn})`, `AggregateFunction(1, ${fn})`)).toBe(false)
        expect(differs(`AggregateFunction(${fn})`, `AggregateFunction(${fn})`)).toBe(true)
      }
      for (const fn of [
        'sumMap, Map(UInt8, UInt64)', 'sumMapIf, Map(UInt8, UInt64), UInt8', "groupConcat(''), String",
        'sumMapForEach, Array(Map(UInt16, UInt64))', 'sumMapArgMax, Map(UInt8, UInt64), Array(UInt8)',
        'groupConcat, String', "groupConcat(',', 3), String",
        "groupConcatResample(';', 3, 0, 10, 1), String, UInt64", "groupConcatResample('', 0, 10, 1), String, UInt64",
      ]) {
        expect(differs(`AggregateFunction(${fn})`, `AggregateFunction(${fn})`)).toBe(false)
        expect(differs(`AggregateFunction(${fn})`, `AggregateFunction(1, ${fn})`)).toBe(true)
      }
      expect(resolve('Array(AggregateFunction(uniqArrayIf, Array(UInt64), UInt8))'))
        .toBe(`Array(AggregateFunction(${prefix}uniqArrayIf, Array(UInt64), UInt8))`)
      expect(resolve('AggregateFunction(uniqMerge, AggregateFunction(uniq, UInt64))'))
        .toBe(`AggregateFunction(${prefix}uniqMerge, AggregateFunction(uniq, UInt64))`)
      expect(resolve('AggregateFunction(sumMapMerge, AggregateFunction(sumMap, Array(UInt8), Array(UInt64)))'))
        .toBe('AggregateFunction(1, sumMapMerge, AggregateFunction(1, sumMap, Array(UInt8), Array(UInt64)))')
      expect(resolve('AggregateFunction(uniqExact, UInt64)')).toBe('AggregateFunction(uniqExact, UInt64)')
      expect(resolve('AggregateFunction(uniq(), UInt64)')).toBe(`AggregateFunction(${prefix}uniq, UInt64)`)
      expect(resolve("AggregateFunction(GROUP_CONCAT(';'), String)")).toBe(`AggregateFunction(${prefix}groupConcat(';'), String)`)
      expect(resolve("AggregateFunction(string_agg(';'), String)")).toBe(`AggregateFunction(${prefix}groupConcat(';'), String)`)
      expect(resolve("AggregateFunction(string_aggTuple(';'), Tuple(String, String))"))
        .toBe(`AggregateFunction(${prefix}groupConcatTuple(';'), Tuple(String, String))`)
      expect(resolve("AggregateFunction(0, STRING_AGGIf(';'), String, UInt8)"))
        .toBe("AggregateFunction(groupConcatIf(';'), String, UInt8)")
      expect(resolve('AggregateFunction(0, medianDeterministic, UInt64, UInt64)'))
        .toBe('AggregateFunction(quantileDeterministic, UInt64, UInt64)')
      expect(resolve('AggregateFunction(sumMappedArrays, Array(UInt8), Array(UInt64))'))
        .toBe('AggregateFunction(1, sumMap, Array(UInt8), Array(UInt64))')
      expect(resolve('AggregateFunction(0, quantile(0.5), UInt64)')).toBe('AggregateFunction(quantile(0.5), UInt64)')
      expect(differs('AggregateFunction(0, quantile(0.5), UInt64)', 'AggregateFunction(quantile(0.75), UInt64)')).toBe(true)
      expect(differs('AggregateFunction(1, sum, UInt64)', 'AggregateFunction(1, max, UInt64)')).toBe(true)
      expect(differs('AggregateFunction(1, uniq, UInt64)', 'AggregateFunction(1, uniq, UInt32)')).toBe(true)
    }
  })

  test('reads aliases once per comparison on the supplied server and warns on denial', async () => {
    const matching = [
      ['Array(Nullable(bigint))', 'Array(Nullable(Int64))'],
      ['Tuple(BIGINT VARCHAR, `VARCHAR` Boolean)', 'Tuple(BIGINT String, VARCHAR Bool)'],
      ['BIGINT UNSIGNED', 'UInt64'],
      ['Exact', 'Int64'],
      ['VARCHAR(255)', 'String'],
      ['Array(VARCHAR(20))', 'Array(String)'],
      ['BIGINT(11) UNSIGNED', 'UInt64'],
      ['Decimal', 'Decimal(10, 0)'],
      ['Decimal(15)', 'Decimal(15, 0)'],
      ['Nullable(Decimal32(0))', 'Nullable(Decimal(9, 0))'],
      ["Array(Enum('a, b'=127,'x  y'=-128))", "Array(Enum8('x  y' = -128, 'a, b' = 127))"],
      ['Decimal32(+2)', 'Decimal(9, 2)'],
      ['Decimal64(0x2)', 'Decimal(18, 2)'],
      ['Decimal128(0b11)', 'Decimal(38, 3)'],
      ['Decimal256(1_2)', 'Decimal(76, 12)'],
      ['Decimal(018, 02)', 'Decimal(18, 2)'],
      ['DECIMAL(+10, +02)', 'Decimal(10, 2)'],
      ['NUMERIC(010, 02)', 'Decimal(10, 2)'],
      ['Decimal(10, 02)', 'Decimal(10, 2)'],
      ['Array(Decimal(+ 0x12, 0b10))', 'Array(Decimal(18, 2))'],
      ['Decimal(0xA)', 'Decimal(10, 0)'],
      ['Decimal()', 'Decimal(10, 0)'],
      ['Decimal(10, 02,)', 'Decimal(10, 2)'],
      ['Decimal512(4)', 'Decimal(153, 4)'],
      ["Enum('new','ready','done')", "Enum8('new'=1,'ready'=2,'done'=3)"],
      ["Enum('new'=126,'ready','done')", "Enum16('new'=126,'ready'=127,'done'=128)"],
      ["Enum('b'=-129,'a')", "Enum16('b'=-129,'a'=-128)"],
      ["Enum('a','b'=4,'c'=6)", "Enum8('a'=1,'b'=4,'c'=6)"],
      ["Enum8('OK','idle')", "Enum8('OK'=1,'idle'=2)"],
      ["Enum16('idle'=3,'ok'=1)", "Enum16('ok'=1,'idle'=3)"],
      ["Enum8('x'=5,'y'=3)", "Enum8('y'=3,'x'=5)"],
      ["Nullable(Enum('x','y'))", "Nullable(Enum8('x'=1,'y'=2))"],
      ["Array(Enum('x'=128,'y'))", "Array(Enum16('x'=128,'y'=129))"],
      ["Enum('red'=+3,'green'=-1)", "Enum8('green'=-1,'red'=3)"],
      ["Enum('x'=0x7F,'y')", "Enum16('x'=127,'y'=128)"],
      ["Enum('x'=1,'y'=- 2)", "Enum8('y'=-2,'x'=1)"],
      ['Nullable(NUMERIC(15))', 'Nullable(Decimal(15, 0))'],
      ['UInt32(11)', 'UInt32'],
      ['String(9)', 'String'],
      ['Int32(11)', 'Int32'],
      ['Float64(23)', 'Float64'],
    ] as const
    const changed = [
      ['Array(BIGINT)', 'Array(Int32)'],
      ['exact', 'Int64'],
      ['Tuple(`BIGINT` String)', 'Tuple(`Int64` String)'],
      ['Tuple(BIGINT String)', 'Tuple(Int64 String)'],
      ["Enum8('BIGINT'=1)", "Enum8('Int64'=1)"],
      ["Enum8('a'=1)", "Enum8('AggregateFunction(groupConcat('=1)"],
      ['Tuple(a UInt32)', 'Tuple(groupConcat UInt32)'],
      ['AggregateFunction(BIGINT, BIGINT)', 'AggregateFunction(Int64, Int64)'],
      ['Nullable(BIGINT)', 'Int64'],
      ['BIGINT(11) UNSIGNED', 'Int64'],
      ['FixedString(12)', 'FixedString(13)'],
      ['Decimal(10, 2)', 'Decimal(10, 3)'],
      ['Decimal32(2)', 'Decimal(8, 2)'],
      ['Decimal32(2)', 'Decimal(9, 3)'],
      ['Decimal32(2, 0)', 'Decimal(9, 2)'],
      ['Decimal32(0xA)', 'Decimal(9, 10)'],
      ['Decimal32(-1)', 'Decimal(9, -1)'],
      ['Decimal32(2.0)', 'Decimal(9, 2)'],
      ['Decimal64(1+1)', 'Decimal(18, 2)'],
      ['Decimal(,02)', 'Decimal(2, 0)'],
      ['Decimal(10,,02)', 'Decimal(10, 2)'],
      ['NUMERIC(0,0)', 'Decimal(0,0)'],
      ['NUMERIC(154,1)', 'Decimal(154,1)'],
      ['NUMERIC(10,11)', 'Decimal(10,11)'],
      ['NUMERIC(010,02)', 'Decimal(11, 2)'],
      ['Decimal64(0x2)', 'Decimal(18, 3)'],
      ['Tuple(px Decimal32(2))', 'Tuple(PX Decimal(9, 2))'],
      ['Array(Decimal32(2))', 'Array(Decimal(18, 2))'],
      ['Nullable(Decimal32(2))', 'Decimal(9, 2)'],
      ["Enum('ok'=1)", "Enum16('ok'=1)"],
      ["Enum('ok'=1)", "Enum8('OK'=1)"],
      ["Enum('a  b'=1)", "Enum8('a b'=1)"],
      ["Enum('ok'=1,'off'=2)", "Enum8('off'=1,'ok'=2)"],
      ["Enum16('ok','off')", "Enum8('ok'=1,'off'=2)"],
      ["Enum('ok','off')", "Enum8('ok'=1,'off'=3)"],
      ["Enum('a'=3,'b'=1,'c')", "Enum8('b'=1,'c'=2,'a'=3)"],
      ["Enum('a','b','c'=3)", "Enum8('a'=1,'b'=2,'c'=3)"],
      ["Enum('a'=18446744073709551615)", "Enum8('a'=-1)"],
      ["Enum('a'=32767,'b')", "Enum16('a'=32767,'b'=32768)"],
      ["Enum('a'=1,'a'=2)", "Enum8('a'=1,'a'=2)"],
      ["Enum('ok'=1,,'off'=2)", "Enum8('ok'=1,'off'=2)"],
      ["Enum('ok'=1,'off'=1)", "Enum8('off'=1)"],
    ] as const
    const types = [...matching, ...changed]
    const columns = (side: 0 | 1) => types.map((pair, index) => ({ name: `c${index}`, type: pair[side] }))
    const definitions = ['one', 'two'].map((name) =>
      table({ database: 'app', name, columns: columns(0), engine: 'MergeTree()', orderBy: [] }))
    const snapshot: Snapshot = { version: 1, generatedAt: '', definitions }
    async function compare(target?: string) {
      const lookups: string[] = []
      const db = {
        listSchemaObjects: async () => definitions,
        listTableDetails: async () => definitions.map((def) => ({
          ...def, columns: columns(1), settings: {}, indexes: [], projections: [],
        })),
        query: async (sql: string) => {
          if (!sql.includes('system.data_type_families')) return []
          lookups.push(sql)
          if (!target) throw new Error('access denied')
          return [
            ...[
              'Tuple', 'Array', 'Nullable', 'AggregateFunction', 'Decimal32', 'Decimal64', 'Decimal128', 'Decimal256', 'Decimal512',
              'Enum', 'Enum8', 'Enum16', 'UInt32', 'String', 'Int32', 'Float64',
            ].map((name) => ({ name, alias_to: '', case_insensitive: 0 })),
            { name: 'Decimal', alias_to: '', case_insensitive: 1 },
            { name: 'NUMERIC', alias_to: 'Decimal', case_insensitive: 1 },
            { name: 'BIGINT', alias_to: target, case_insensitive: 1 },
            { name: 'BIGINT UNSIGNED', alias_to: 'UInt64', case_insensitive: 1 },
            { name: 'VARCHAR', alias_to: 'String', case_insensitive: 1 },
            { name: 'boolean', alias_to: 'Bool', case_insensitive: 1 },
            { name: 'Exact', alias_to: 'Int64', case_insensitive: 0 },
          ]
        },
      } as unknown as ClickHouseExecutor
      const payload = await buildDriftPayload({}, '/tmp/meta', snapshot, undefined, db)
      expect(lookups).toHaveLength(1)
      expect(lookups[0]).toContain('toTypeName(uniqState(toUInt64(1)))')
      expect(lookups[0]).not.toContain('groupConcatState')
      return payload
    }
    const first = await compare('Int64')
    expect(first.warning).toBeUndefined()
    expect(first.tableDrift).toHaveLength(2)
    for (const item of first.tableDrift) expect(item.changedColumns).toEqual(columns(0).slice(matching.length).map((c) => c.name).sort())
    const second = await compare('Int32')
    expect(second.tableDrift[0]?.changedColumns).toContain('c0')
    expect(second.tableDrift[0]?.changedColumns).not.toContain(`c${matching.length}`)
    const denied = await compare()
    expect(denied.warning).toContain('system.data_type_families')
    expect(denied.tableDrift[0]?.changedColumns).toHaveLength(types.length)
  })

  test('compares a column type in the spacing ClickHouse stores, quotes as written', () => {
    const pairs: Array<[string, string]> = [
      ['Decimal(10,2)', 'Decimal(10, 2)'],
      ["DateTime64(3,'UTC')", "DateTime64(3, 'UTC')"],
      ['Map(String,UInt64)', 'Map(String, UInt64)'],
      ['Tuple(a UInt8,b String)', 'Tuple(a UInt8, b String)'],
      ["Enum8('a'=1,'b'=2)", "Enum8('a' = 1, 'b' = 2)"],
    ]
    for (const [declared, stored] of pairs) {
      expect(compareColumn({ name: 'value', type: declared }, { name: 'value', type: stored })).toBeNull()
    }
    expect(compareColumn({ name: 'value', type: 'Decimal(10,2)', nullable: true }, { name: 'value', type: 'Decimal(10, 2)', nullable: true })).toBeNull()
    expect(compareColumn({ name: 'value', type: "Enum8('a b'=1)" }, { name: 'value', type: "Enum8('a  b' = 1)" })?.changedColumns).toEqual(['value'])
  })

  test('compares a literal default by value, as generate does', () => {
    const same: Array<[ColumnDefinition['default'], string]> = [
      [1e21, '1e21'],
      // ClickHouse stores `9007199254740993.` as the Float64 it reads.
      [{ expression: '9007199254740993.' }, '9007199254740992.'],
      [2.0, '2.'],
      ["it's", "'it\\'s'"],
      // The `)` inside the heredoc is text, so the outer pair still wraps it (#587).
      [{ expression: '($$a)$$)' }, "'a)'"],
    ]
    for (const [declared, stored] of same) {
      expect(compareColumn({ name: 'value', type: 'Float64', default: declared }, { name: 'value', type: 'Float64', default: stored })).toBeNull()
    }
    const changed: Array<[ColumnDefinition['default'], string]> = [
      [{ expression: '18446744073709551615' }, '18446744073709551614'],
      ['e', "'\\e'"],
    ]
    for (const [declared, stored] of changed) {
      expect(compareColumn({ name: 'value', type: 'String', default: declared }, { name: 'value', type: 'String', default: stored })?.changedColumns).toEqual(['value'])
    }
  })

  test('takes a live table without index_granularity as the configured server default', () => {
    const expected = table({
      database: 'app', name: 'events', engine: 'MergeTree()', orderBy: ['id'],
      columns: [{ name: 'id', type: 'UInt64' }],
      settings: { index_granularity: 4096 },
    })
    const actual = { engine: 'MergeTree()', orderBy: '(id)', primaryKey: '(id)', columns: [{ name: 'id', type: 'UInt64' }], settings: {}, indexes: [], projections: [] }
    expect(compareTableShape(expected, actual, undefined, 4096)).toBeNull()
    expect(compareTableShape(expected, actual)?.settingDiffs).toEqual(['index_granularity'])
  })
})

describe('@chkit/cli drift: text index expressions as ClickHouse stores them', () => {
  // Stand-in for ClickHouse's formatter on the fragments under test. The real
  // formatter runs over test/fixtures/text-index-expressions.json in
  // text-index.e2e.test.ts.
  const formatted = new Map([
    ["if(NOT a AND b, s, '')", "if((NOT a) AND b, s, '')"],
    ["if((NOT a) AND b, s, '')", "if((NOT a) AND b, s, '')"],
  ])
  const canonicalizer: SqlCanonicalizer = {
    expression: (fragment) => formatted.get(fragment) ?? null,
    query: () => null,
  }
  const columns: ColumnDefinition[] = [
    { name: 'id', type: 'UInt64' },
    { name: 's', type: 'String' },
    { name: 'a', type: 'UInt8' },
    { name: 'b', type: 'UInt8' },
  ]
  const textIndex = (expression: string, tokenizer = 'splitByNonAlpha') => ({
    name: 'idx',
    type: 'text' as const,
    expression,
    tokenizer,
  })
  const expected = (expression: string, tokenizer?: string) =>
    table({
      database: 'app',
      name: 'docs',
      engine: 'MergeTree()',
      columns,
      primaryKey: ['id'],
      orderBy: ['id'],
      indexes: [textIndex(expression, tokenizer)],
    })
  // What ClickHouse stores: ObsessionDB keeps the outer parentheses (#512).
  const actual = (expression: string) => ({
    engine: 'MergeTree()',
    primaryKey: '(id)',
    orderBy: '(id)',
    columns,
    settings: {},
    indexes: [{ ...textIndex(expression), granularity: 100000000 }],
    projections: [],
  })

  test('the text index expression reaches the canonicalizer, outer parentheses peeled', () => {
    const { expressions } = collectTableSqlFragments(
      expected("if(NOT a AND b, s, '')"),
      actual("(if((NOT a) AND b, s, ''))"),
    )
    expect(expressions).toContain("if(NOT a AND b, s, '')")
    expect(expressions).toContain("if((NOT a) AND b, s, '')")
  })

  test('the spaces inside a string literal reach the canonicalizer intact', () => {
    const { expressions } = collectTableSqlFragments(
      expected("concat(s,  '  ')"),
      actual("concat(s, '  ')"),
    )
    expect(expressions).toContain("concat(s, '  ')")
  })

  test('NOT a AND b reads clean against the parentheses ClickHouse adds', () => {
    const live = actual("(if((NOT a) AND b, s, ''))")
    expect(compareTableShape(expected("if(NOT a AND b, s, '')"), live)?.indexDiffs).toEqual(['idx'])
    expect(compareTableShape(expected("if(NOT a AND b, s, '')"), live, canonicalizer)).toBeNull()
  })

  test('a different tokenizer still drifts when the expressions canonicalize equal', () => {
    const detail = compareTableShape(
      expected("if(NOT a AND b, s, '')", "splitByString([' '])"),
      actual("if((NOT a) AND b, s, '')"),
      canonicalizer,
    )
    expect(detail?.indexDiffs).toEqual(['idx'])
  })
})

describe('@chkit/cli drift: column default expressions as ClickHouse stores them (#752)', () => {
  // Stand-in for ClickHouse's formatter on the fragments under test; the real
  // formatter runs in drift.e2e.test.ts.
  const formatted = new Map([
    ['id*2+1', '(id * 2) + 1'],
    ['(id * 2) + 1', '(id * 2) + 1'],
    ['ts + INTERVAL 1 DAY', 'ts + toIntervalDay(1)'],
    ['ts + toIntervalDay(1)', 'ts + toIntervalDay(1)'],
  ])
  const canonicalizer: SqlCanonicalizer = {
    expression: (fragment) => formatted.get(fragment) ?? null,
    query: () => null,
  }
  const compare = (declared: ColumnDefinition, stored: ColumnDefinition, format?: SqlCanonicalizer) =>
    compareTableShape(
      table({
        database: 'app',
        name: 'events',
        engine: 'MergeTree()',
        columns: [{ name: 'id', type: 'UInt64' }, { name: 'ts', type: 'DateTime' }, declared],
        primaryKey: ['id'],
        orderBy: ['id'],
      }),
      {
        engine: 'MergeTree()',
        primaryKey: '(id)',
        orderBy: '(id)',
        columns: [{ name: 'id', type: 'UInt64' }, { name: 'ts', type: 'DateTime' }, stored],
        settings: {},
        indexes: [],
        projections: [],
      },
      format
    )

  test('DEFAULT, MATERIALIZED and ALIAS expressions read clean against how ClickHouse stores them', () => {
    const pairs: Array<[ColumnDefinition, ColumnDefinition]> = [
      [
        { name: 'v', type: 'UInt64', default: 'fn: id*2+1 ' },
        { name: 'v', type: 'UInt64', default: '(id * 2) + 1' },
      ],
      [
        { name: 'v', type: 'DateTime', defaultKind: 'MATERIALIZED', default: { expression: 'ts + INTERVAL 1 DAY' } },
        { name: 'v', type: 'DateTime', defaultKind: 'MATERIALIZED', default: 'ts + toIntervalDay(1)' },
      ],
      [
        { name: 'v', type: 'UInt64', defaultKind: 'ALIAS', default: 'fn:id*2+1' },
        { name: 'v', type: 'UInt64', defaultKind: 'ALIAS', default: '(id * 2) + 1' },
      ],
    ]
    for (const [declared, stored] of pairs) {
      expect(compare(declared, stored)?.changedColumns).toEqual(['v'])
      expect(compare(declared, stored, canonicalizer)).toBeNull()
    }
  })

  test('a different expression still drifts, and one the server cannot format compares as before', () => {
    const declared: ColumnDefinition = { name: 'v', type: 'UInt64', default: 'fn:id*2+1' }
    expect(compare(declared, { ...declared, default: 'id + 1' }, canonicalizer)?.changedColumns).toEqual(['v'])
    const spaced: ColumnDefinition = { name: 'v', type: 'UInt64', default: 'fn:cityHash64(id,id)' }
    expect(compare(spaced, { ...spaced, default: 'cityHash64(id, id)' }, canonicalizer)).toBeNull()
    expect(compare(spaced, { ...spaced, default: 'cityHash64(id, ts)' }, canonicalizer)?.changedColumns).toEqual(['v'])
  })

  test('literal and synthetic EPHEMERAL defaults keep their own comparison', () => {
    const anything: SqlCanonicalizer = { expression: () => 'same', query: () => null }
    const literal: ColumnDefinition = { name: 'v', type: 'UInt64', default: 1 }
    expect(compare(literal, { ...literal, default: '2' }, anything)?.changedColumns).toEqual(['v'])
    expect(compare({ ...literal, default: 2.0 }, { ...literal, default: '2.' }, anything)).toBeNull()
    const ephemeral: ColumnDefinition = { name: 'v', type: 'Int64', defaultKind: 'EPHEMERAL' }
    expect(compare({ ...ephemeral, default: "fn:defaultValueOfTypeName('Int64')" }, ephemeral, anything)).toBeNull()
  })

  test('collectTableSqlFragments gathers column expressions from both sides, not literals', () => {
    const expected = table({
      database: 'app',
      name: 'events',
      engine: 'MergeTree()',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'a', type: 'UInt64', default: 'fn: id*2+1 ' },
        { name: 'b', type: 'String', default: 'x' },
        { name: 'c', type: 'Int64', defaultKind: 'EPHEMERAL', default: "fn:defaultValueOfTypeName('Int64')" },
      ],
      primaryKey: ['id'],
      orderBy: ['id'],
    })
    const actual = {
      engine: 'MergeTree()',
      primaryKey: '(id)',
      orderBy: '(id)',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'a', type: 'UInt64', default: '(id * 2) + 1' },
        { name: 'b', type: 'String', default: "'x'" },
        { name: 'c', type: 'Int64', defaultKind: 'EPHEMERAL' as const },
      ],
      settings: {},
      indexes: [],
      projections: [],
    }
    const { expressions } = collectTableSqlFragments(expected, actual)
    expect(expressions).toContain('id*2+1')
    expect(expressions).toContain('(id * 2) + 1')
    expect(expressions).not.toContain("'x'")
    expect(expressions).not.toContain("defaultValueOfTypeName('Int64')")
  })
})
