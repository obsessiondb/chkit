import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createClient } from '@clickhouse/client'
import type {
  ColumnDefinition,
  SkipIndexDefinition,
  TableDefinition,
} from './model-types.js'
import { table, view, materializedView, dictionary } from './model.js'
import { toCreateSQL, renderDictionarySQL } from './sql.js'
import {
  renderAlterAddColumn,
  renderAlterModifyColumn,
  renderAlterDropColumn,
  renderAlterAddIndex,
  renderAlterDropIndex,
  renderAlterAddProjection,
  renderAlterDropProjection,
  renderAlterModifyRefresh,
  renderAlterModifySetting,
  renderAlterRemoveCodec,
  renderAlterResetSetting,
  renderAlterModifyTTL,
} from './sql.js'
import { planDiff } from './planner.js'

// LOCAL_STACK_ENV of @chkit/clickhouse/e2e-testkit, which core cannot depend on.
const env = {
  url: `http://localhost:${process.env.CHKIT_TEST_PORT?.trim() || '8123'}`,
  username: 'default',
  password: 'chkit-ci',
  database: 'default',
}

interface QueryClient {
  query(sql: string): Promise<void>
  close(): Promise<void>
}

function createQueryClient(): QueryClient {
  const client = createClient({
    url: env.url,
    username: env.username,
    password: env.password,
    database: env.database,
    clickhouse_settings: {
      wait_end_of_query: 1,
    },
  })

  return {
    async query(sql: string) {
      const rs = await client.query({ query: sql })
      await rs.close()
    },
    async close() {
      await client.close()
    },
  }
}

async function assertValidSQL(client: QueryClient, sql: string): Promise<void> {
  const cleaned = sql
    .replace(/;\s*$/, '')
    .replace(/\bSYNC\s*$/i, '')
    .trim()

  try {
    await client.query(`EXPLAIN AST ${cleaned}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Invalid SQL:\n${cleaned}\n\nClickHouse error:\n${message}`)
  }
}

function baseTable(overrides?: Partial<Omit<TableDefinition, 'kind'>>): TableDefinition {
  return table({
    database: 'default',
    name: 'test_table',
    columns: [{ name: 'id', type: 'UInt64' }],
    engine: 'MergeTree()',
    primaryKey: ['id'],
    orderBy: ['id'],
    ...overrides,
  })
}

describe('SQL validation via EXPLAIN AST', () => {
  let client: QueryClient

  beforeAll(() => {
    client = createQueryClient()
  })

  test('CREATE TABLE — primitive, parameterized and nested column types', async () => {
    const types = [
      'String',
      'UInt8',
      'UInt16',
      'UInt32',
      'UInt64',
      'UInt128',
      'UInt256',
      'Int8',
      'Int16',
      'Int32',
      'Int64',
      'Int128',
      'Int256',
      'Float32',
      'Float64',
      'Bool',
      'Date',
      'DateTime',
      'DateTime64',
      'Date32',
      'DateTime64(3)',
      "DateTime64(3, 'UTC')",
      'FixedString(10)',
      'Decimal(18, 4)',
      'Decimal32(2)',
      'Decimal64(4)',
      'Decimal128(6)',
      'Nullable(String)',
      'LowCardinality(String)',
      'LowCardinality(Nullable(String))',
      'Array(String)',
      'Array(UInt32)',
      'Array(Array(String))',
      'Map(String, UInt64)',
      'Tuple(String, UInt32)',
      'Tuple(String, Array(UInt32))',
      'Array(Tuple(String, Array(UInt32)))',
      "Enum8('a' = 1, 'b' = 2)",
      "Enum16('active' = 1, 'inactive' = 2, 'deleted' = 3)",
      'SimpleAggregateFunction(sum, UInt64)',
      'SimpleAggregateFunction(max, DateTime)',
    ]
    const def = baseTable({
      columns: [{ name: 'id', type: 'UInt64' }, ...types.map((type, index) => ({ name: `c${index}`, type }))],
    })
    await assertValidSQL(client, toCreateSQL(def))
  })

  describe('CREATE TABLE — column defaults', () => {
    const defaults: Array<{ label: string; col: ColumnDefinition }> = [
      { label: 'string literal', col: { name: 'status', type: 'String', default: 'active' } },
      { label: 'numeric', col: { name: 'count', type: 'UInt32', default: 0 } },
      { label: 'boolean', col: { name: 'flag', type: 'Bool', default: false } },
      { label: 'fn: now()', col: { name: 'created_at', type: 'DateTime', default: 'fn:now()' } },
      {
        label: 'fn: toDate(now())',
        col: { name: 'created_date', type: 'Date', default: 'fn:toDate(now())' },
      },
      {
        label: 'expression object now64(3)',
        col: { name: 'updated_at', type: "DateTime64(3, 'UTC')", default: { expression: 'now64(3)' } },
      },
      {
        label: 'MATERIALIZED expression object with a comment',
        col: {
          name: 'created_date',
          type: 'Date',
          defaultKind: 'MATERIALIZED',
          default: { expression: 'toDate(now()) -- day of insert' },
          comment: 'insert day',
        },
      },
    ]

    for (const { label, col } of defaults) {
      test(`default: ${label}`, async () => {
        const def = baseTable({
          columns: [{ name: 'id', type: 'UInt64' }, col],
        })
        await assertValidSQL(client, toCreateSQL(def))
      })
    }

    test('default: expression with a line comment before another column', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'ts', type: 'DateTime', default: { expression: 'now() -- set on insert' } },
          { name: 'n', type: 'UInt8' },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })
  })

  describe('CREATE TABLE — column codec', () => {
    const codecCases: Array<{ label: string; col: ColumnDefinition }> = [
      { label: 'ZSTD(3)', col: { name: 'payload', type: 'String', codec: { kind: 'ZSTD', level: 3 } } },
      { label: 'LZ4HC(9)', col: { name: 'payload', type: 'String', codec: { kind: 'LZ4HC', level: 9 } } },
      { label: 'NONE', col: { name: 'payload', type: 'String', codec: { kind: 'NONE' } } },
      {
        label: 'Delta(4) + ZSTD(3)',
        col: {
          name: 'payload',
          type: 'Int64',
          codec: [
            { kind: 'Delta', size: 4 },
            { kind: 'ZSTD', level: 3 },
          ],
        },
      },
      { label: 'T64', col: { name: 'payload', type: 'Int64', codec: { kind: 'T64' } } },
    ]

    for (const { label, col } of codecCases) {
      test(`codec: ${label}`, async () => {
        const def = baseTable({ columns: [{ name: 'id', type: 'UInt64' }, col] })
        await assertValidSQL(client, toCreateSQL(def))
      })
    }

    test('codec + DEFAULT combined', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          {
            name: 'ts',
            type: 'DateTime',
            codec: { kind: 'ZSTD', level: 3 },
            default: 'fn:now()',
          },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('codec on nullable column', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'note', type: 'String', nullable: true, codec: { kind: 'ZSTD', level: 3 } },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('ALTER MODIFY COLUMN with codec', async () => {
      const def = baseTable()
      await assertValidSQL(
        client,
        renderAlterModifyColumn(def, {
          name: 'value',
          type: 'String',
          codec: { kind: 'ZSTD', level: 6 },
        })
      )
    })

    test('ALTER MODIFY COLUMN REMOVE CODEC', async () => {
      const def = baseTable()
      await assertValidSQL(client, renderAlterRemoveCodec(def, 'payload'))
    })
  })

  describe('CREATE TABLE — column comments & nullable', () => {
    test('column with comment', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'name', type: 'String', comment: 'User name' },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('column with escaped quote in comment', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'name', type: 'String', comment: "User's full name" },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('nullable column', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'email', type: 'String', nullable: true },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('nullable column with default and comment', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          {
            name: 'nickname',
            type: 'String',
            nullable: true,
            default: 'anon',
            comment: 'Display name',
          },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })
  })

  describe('CREATE TABLE — engine family', () => {
    const engines = [
      { engine: 'MergeTree()', extra: {} },
      {
        engine: 'ReplacingMergeTree(version)',
        extra: {
          columns: [
            { name: 'id', type: 'UInt64' },
            { name: 'version', type: 'UInt64' },
          ],
        },
      },
      {
        engine: 'SummingMergeTree(amount)',
        extra: {
          columns: [
            { name: 'id', type: 'UInt64' },
            { name: 'amount', type: 'Float64' },
          ],
        },
      },
      { engine: 'AggregatingMergeTree()', extra: {} },
      {
        engine: 'CollapsingMergeTree(sign)',
        extra: {
          columns: [
            { name: 'id', type: 'UInt64' },
            { name: 'sign', type: 'Int8' },
          ],
        },
      },
      {
        engine: 'VersionedCollapsingMergeTree(sign, version)',
        extra: {
          columns: [
            { name: 'id', type: 'UInt64' },
            { name: 'sign', type: 'Int8' },
            { name: 'version', type: 'UInt64' },
          ],
        },
      },
    ]

    for (const { engine, extra } of engines) {
      test(`engine: ${engine}`, async () => {
        const def = baseTable({ engine, ...extra })
        await assertValidSQL(client, toCreateSQL(def))
      })
    }
  })

  describe('CREATE TABLE — PARTITION BY', () => {
    const partitions = [
      { label: 'toYYYYMM', expr: 'toYYYYMM(created_at)' },
      { label: 'toDate', expr: 'toDate(created_at)' },
      { label: 'tuple', expr: 'tuple(region, toYYYYMM(created_at))' },
    ]

    for (const { label, expr } of partitions) {
      test(`partitionBy: ${label}`, async () => {
        const def = baseTable({
          columns: [
            { name: 'id', type: 'UInt64' },
            { name: 'created_at', type: 'DateTime' },
            { name: 'region', type: 'String' },
          ],
          partitionBy: expr,
        })
        await assertValidSQL(client, toCreateSQL(def))
      })
    }
  })

  describe('CREATE TABLE — ORDER BY / PRIMARY KEY', () => {
    test('multi-column order by', async () => {
      const def = baseTable({
        columns: [
          { name: 'tenant_id', type: 'UInt64' },
          { name: 'id', type: 'UInt64' },
          { name: 'created_at', type: 'DateTime' },
        ],
        primaryKey: ['tenant_id', 'id'],
        orderBy: ['tenant_id', 'id', 'created_at'],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('expression in order by', async () => {
      const sql = `CREATE TABLE IF NOT EXISTS default.test_expr_order
(
  \`id\` UInt64,
  \`created_at\` DateTime
) ENGINE = MergeTree()
PRIMARY KEY (\`id\`)
ORDER BY (\`id\`, toDate(\`created_at\`))`
      await assertValidSQL(client, sql)
    })
  })

  describe('CREATE TABLE — TTL', () => {
    test('simple TTL', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'created_at', type: 'DateTime' },
        ],
        ttl: 'created_at + INTERVAL 30 DAY',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('TTL with DELETE', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'created_at', type: 'DateTime' },
        ],
        ttl: 'created_at + INTERVAL 90 DAY DELETE',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })
  })

  describe('CREATE TABLE — SETTINGS', () => {
    test('numeric setting', async () => {
      const def = baseTable({
        settings: { index_granularity: 8192 },
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('multiple settings', async () => {
      const def = baseTable({
        settings: {
          index_granularity: 8192,
          min_bytes_for_wide_part: 0,
        },
      })
      await assertValidSQL(client, toCreateSQL(def))
    })
  })

  describe('CREATE TABLE — skip indexes', () => {
    const indexes: Array<{ label: string; idx: SkipIndexDefinition }> = [
      {
        label: 'minmax',
        idx: { name: 'idx_ts', expression: 'created_at', type: 'minmax', granularity: 3 },
      },
      {
        label: 'set',
        idx: {
          name: 'idx_status',
          expression: 'status',
          type: 'set',
          maxRows: 100,
          granularity: 2,
        },
      },
      {
        label: 'set unbounded',
        idx: {
          name: 'idx_status_all',
          expression: 'status',
          type: 'set',
          maxRows: 0,
          granularity: 2,
        },
      },
      {
        label: 'bloom_filter',
        idx: { name: 'idx_email', expression: 'email', type: 'bloom_filter', granularity: 1 },
      },
      {
        label: 'bloom_filter with falsePositiveRate',
        idx: {
          name: 'idx_email2',
          expression: 'email',
          type: 'bloom_filter',
          falsePositiveRate: 0.01,
          granularity: 1,
        },
      },
      {
        label: 'tokenbf_v1',
        idx: {
          name: 'idx_body',
          expression: 'body',
          type: 'tokenbf_v1',
          sizeBytes: 10240,
          hashFunctions: 3,
          randomSeed: 0,
          granularity: 1,
        },
      },
      {
        label: 'ngrambf_v1',
        idx: {
          name: 'idx_name',
          expression: 'name',
          type: 'ngrambf_v1',
          ngramSize: 3,
          sizeBytes: 256,
          hashFunctions: 2,
          randomSeed: 0,
          granularity: 1,
        },
      },
      {
        label: 'expression index',
        idx: { name: 'idx_lower', expression: 'lower(name)', type: 'bloom_filter', granularity: 1 },
      },
    ]

    for (const { label, idx } of indexes) {
      test(`index: ${label}`, async () => {
        const def = baseTable({
          columns: [
            { name: 'id', type: 'UInt64' },
            { name: 'created_at', type: 'DateTime' },
            { name: 'status', type: 'String' },
            { name: 'email', type: 'String' },
            { name: 'body', type: 'String' },
            { name: 'name', type: 'String' },
          ],
          indexes: [idx],
        })
        await assertValidSQL(client, toCreateSQL(def))
      })
    }
  })

  describe('CREATE TABLE — projections', () => {
    test('simple projection', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'status', type: 'String' },
        ],
        projections: [
          { name: 'proj_status', query: 'SELECT status, count() GROUP BY status' },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('projection with ORDER BY', async () => {
      const def = baseTable({
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'created_at', type: 'DateTime' },
        ],
        projections: [
          { name: 'proj_ts', query: 'SELECT * ORDER BY created_at' },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })
  })

  test('CREATE TABLE — table comment', async () => {
    const def = baseTable({ comment: 'Main events table' })
    await assertValidSQL(client, toCreateSQL(def))
  })

  test('CREATE TABLE — table comment with escaped quote', async () => {
    const def = baseTable({ comment: "User's activity log" })
    await assertValidSQL(client, toCreateSQL(def))
  })

  test('CREATE TABLE — kitchen sink', async () => {
    const def = table({
      database: 'default',
      name: 'kitchen_sink',
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'tenant_id', type: 'UInt32' },
        { name: 'name', type: 'String', comment: 'Full name' },
        { name: 'email', type: 'String', nullable: true },
        { name: 'status', type: "Enum8('active' = 1, 'inactive' = 2)" },
        { name: 'score', type: 'Float64', default: 0 },
        { name: 'tags', type: 'Array(String)' },
        { name: 'metadata', type: 'Map(String, String)' },
        { name: 'created_at', type: 'DateTime', default: 'fn:now()' },
        { name: 'updated_at', type: 'Nullable(DateTime)' },
        { name: 'amount', type: 'Decimal(18, 4)' },
        { name: 'flags', type: 'UInt8', default: 0, comment: 'Bitmask flags' },
      ],
      engine: 'MergeTree()',
      primaryKey: ['tenant_id', 'id'],
      orderBy: ['tenant_id', 'id', 'created_at'],
      partitionBy: 'toYYYYMM(created_at)',
      ttl: 'created_at + INTERVAL 365 DAY',
      settings: { index_granularity: 8192 },
      indexes: [
        { name: 'idx_email', expression: 'email', type: 'bloom_filter', granularity: 1 },
        { name: 'idx_ts', expression: 'created_at', type: 'minmax', granularity: 3 },
      ],
      projections: [
        { name: 'proj_status', query: 'SELECT status, count() GROUP BY status' },
      ],
      comment: 'All-in-one test table',
    })
    await assertValidSQL(client, toCreateSQL(def))
  })

  test('CREATE TABLE — many columns', async () => {
    const columns: ColumnDefinition[] = [{ name: 'id', type: 'UInt64' }]
    for (let i = 0; i < 25; i++) {
      columns.push({ name: `col_${i}`, type: i % 2 === 0 ? 'String' : 'UInt32' })
    }
    const def = baseTable({ columns })
    await assertValidSQL(client, toCreateSQL(def))
  })

  test('CREATE TABLE — reserved word column names', async () => {
    const def = baseTable({
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'select', type: 'String' },
        { name: 'from', type: 'String' },
        { name: 'table', type: 'UInt32' },
        { name: 'index', type: 'UInt32' },
      ],
    })
    await assertValidSQL(client, toCreateSQL(def))
  })

  test('CREATE TABLE — deeply nested type', async () => {
    const def = baseTable({
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'nested', type: 'Array(Tuple(String, Array(UInt32)))' },
      ],
    })
    await assertValidSQL(client, toCreateSQL(def))
  })

  describe('CREATE VIEW', () => {
    test('simple view', async () => {
      const def = view({
        database: 'default',
        name: 'test_view',
        as: 'SELECT 1 AS x',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('view with comment', async () => {
      const def = view({
        database: 'default',
        name: 'test_view_comment',
        as: 'SELECT id FROM default.source',
        comment: "A test view's comment",
      })
      await assertValidSQL(client, toCreateSQL(def))
    })
  })

  describe('CREATE MATERIALIZED VIEW', () => {
    test('MV with target table', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_mv',
        to: { database: 'default', name: 'target_table' },
        as: 'SELECT id, count() AS cnt FROM default.source GROUP BY id',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('MV with comment', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_mv_comment',
        to: { database: 'default', name: 'target_table' },
        as: 'SELECT id FROM default.source',
        comment: "A test MV's comment",
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('refreshable MV with APPEND + EMPTY + comment', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_rmv_comment',
        to: { database: 'default', name: 'rmv_target' },
        refresh: { every: '1 HOUR', append: true, empty: true },
        as: 'SELECT id FROM default.source',
        comment: 'A test refreshable MV',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('MV with aggregation SELECT', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_mv_agg',
        to: { database: 'default', name: 'agg_target' },
        as: 'SELECT toDate(created_at) AS day, sum(amount) AS total FROM default.events GROUP BY day',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('refreshable MV — REFRESH EVERY + TO', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_rmv',
        to: { database: 'default', name: 'rmv_target' },
        refresh: { every: '1 HOUR' },
        as: 'SELECT id, count() AS cnt FROM default.source GROUP BY id',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('refreshable MV — APPEND + OFFSET + RANDOMIZE + SETTINGS', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_rmv_append',
        to: { database: 'default', name: 'rmv_append_target' },
        refresh: {
          every: '1 DAY',
          offset: '2 HOUR',
          randomize: '5 MINUTE',
          settings: { refresh_retries: 3 },
          append: true,
        },
        as: 'SELECT toDate(created_at) AS day, count() AS c FROM default.events GROUP BY day',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('refreshable MV — REFRESH AFTER (no DEPENDS ON, per ClickHouse rule)', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_rmv_after',
        to: { database: 'default', name: 'rmv_after_target' },
        refresh: { after: '10 MINUTE' },
        as: 'SELECT id FROM default.source',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('refreshable MV — REFRESH EVERY + DEPENDS ON', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_rmv_deps',
        to: { database: 'default', name: 'rmv_deps_target' },
        refresh: {
          every: '1 HOUR',
          dependsOn: [{ database: 'default', name: 'upstream_mv' }],
        },
        as: 'SELECT id FROM default.source',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('refreshable MV — EMPTY clause', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_rmv_empty',
        to: { database: 'default', name: 'rmv_empty_target' },
        refresh: { every: '1 HOUR', empty: true },
        as: 'SELECT id FROM default.source',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })
  })

  describe('CREATE DICTIONARY', () => {
    const baseDictionary = {
      database: 'default',
      name: 'test_dict',
      attributes: [
        { name: 'id', type: 'UInt64' },
        { name: 'name', type: 'String' },
      ],
      primaryKey: ['id'],
      source: "FILE(path '/dev/null' format 'CSV')",
      layout: 'FLAT()',
      lifetime: '300',
    } as const

    test('minimal dictionary', async () => {
      const def = dictionary({ ...baseDictionary })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('dictionary with DEFAULT / EXPRESSION / HIERARCHICAL attributes', async () => {
      const def = dictionary({
        ...baseDictionary,
        attributes: [
          { name: 'id', type: 'UInt64' },
          { name: 'name', type: 'String', default: '' },
          { name: 'parent_id', type: 'UInt64', hierarchical: true },
          { name: 'upper_name', type: 'String', expression: 'upper(name)' },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('dictionary with COMPLEX_KEY_HASHED layout and composite primary key', async () => {
      const def = dictionary({
        ...baseDictionary,
        attributes: [
          { name: 'a', type: 'String' },
          { name: 'b', type: 'String' },
          { name: 'value', type: 'String' },
        ],
        primaryKey: ['a', 'b'],
        layout: 'COMPLEX_KEY_HASHED()',
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('dictionary with comment', async () => {
      const def = dictionary({ ...baseDictionary, comment: 'A test dictionary' })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('CREATE OR REPLACE DICTIONARY', async () => {
      const def = dictionary({ ...baseDictionary })
      await assertValidSQL(client, renderDictionarySQL(def, true))
    })

    test('dictionary with RANGE_HASHED layout, RANGE, and SETTINGS', async () => {
      const def = dictionary({
        ...baseDictionary,
        attributes: [
          { name: 'id', type: 'UInt64' },
          { name: 'start_date', type: 'Date' },
          { name: 'end_date', type: 'Date' },
          { name: 'value', type: 'String' },
        ],
        layout: 'RANGE_HASHED()',
        range: { min: 'start_date', max: 'end_date' },
        settings: { dictionary_use_async_executor: 1, max_threads: 4 },
      })
      await assertValidSQL(client, toCreateSQL(def))
    })

    test('dictionary with a BIDIRECTIONAL hierarchical attribute', async () => {
      const def = dictionary({
        ...baseDictionary,
        attributes: [
          { name: 'id', type: 'UInt64' },
          { name: 'parent_id', type: 'UInt64', hierarchical: true, bidirectional: true },
          { name: 'name', type: 'String' },
        ],
      })
      await assertValidSQL(client, toCreateSQL(def))
    })
  })

  describe('ALTER TABLE — MODIFY REFRESH', () => {
    test('MODIFY REFRESH EVERY', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_rmv',
        to: { database: 'default', name: 'rmv_target' },
        refresh: { every: '30 MINUTE' },
        as: 'SELECT 1',
      })
      await assertValidSQL(client, renderAlterModifyRefresh(def))
    })

    test('MODIFY REFRESH with APPEND preserved (Rule 2)', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_rmv',
        to: { database: 'default', name: 'rmv_target' },
        refresh: { every: '30 SECOND', append: true },
        as: 'SELECT 1',
      })
      await assertValidSQL(client, renderAlterModifyRefresh(def))
    })

    test('MODIFY REFRESH AFTER + RANDOMIZE + SETTINGS', async () => {
      const def = materializedView({
        database: 'default',
        name: 'test_rmv',
        to: { database: 'default', name: 'rmv_target' },
        refresh: {
          after: '5 MINUTE',
          randomize: '30 SECOND',
          settings: { refresh_retries: 3 },
        },
        as: 'SELECT 1',
      })
      await assertValidSQL(client, renderAlterModifyRefresh(def))
    })
  })

  describe('ALTER TABLE — ADD COLUMN', () => {
    const addColumnCases: Array<{ label: string; col: ColumnDefinition }> = [
      { label: 'simple string', col: { name: 'name', type: 'String' } },
      { label: 'nullable', col: { name: 'email', type: 'String', nullable: true } },
      { label: 'with default', col: { name: 'score', type: 'Float64', default: 0 } },
      { label: 'with fn default', col: { name: 'ts', type: 'DateTime', default: 'fn:now()' } },
      { label: 'with expression default', col: { name: 'ts', type: 'DateTime', default: { expression: 'now()' } } },
      {
        label: 'with commented expression default and a comment',
        col: { name: 'ts', type: 'DateTime', default: { expression: 'now() -- set on insert' }, comment: 'insert time' },
      },
      { label: 'with comment', col: { name: 'notes', type: 'String', comment: 'User notes' } },
      { label: 'complex type', col: { name: 'tags', type: 'Array(String)' } },
    ]

    for (const { label, col } of addColumnCases) {
      test(`ADD COLUMN: ${label}`, async () => {
        const def = baseTable()
        await assertValidSQL(client, renderAlterAddColumn(def, col))
      })
    }
  })

  describe('ALTER TABLE — MODIFY COLUMN', () => {
    test('type change', async () => {
      const def = baseTable()
      await assertValidSQL(client, renderAlterModifyColumn(def, { name: 'id', type: 'UInt128' }))
    })

    test('nullable change', async () => {
      const def = baseTable()
      await assertValidSQL(
        client,
        renderAlterModifyColumn(def, { name: 'value', type: 'String', nullable: true })
      )
    })

    test('default change', async () => {
      const def = baseTable()
      await assertValidSQL(
        client,
        renderAlterModifyColumn(def, { name: 'value', type: 'String', default: 'unknown' })
      )
    })
  })

  test('ALTER TABLE — DROP COLUMN', async () => {
    const def = baseTable()
    await assertValidSQL(client, renderAlterDropColumn(def, 'old_column'))
  })

  describe('ALTER TABLE — ADD INDEX', () => {
    const indexCases: Array<{ label: string; idx: SkipIndexDefinition }> = [
      {
        label: 'minmax',
        idx: { name: 'idx_ts', expression: 'created_at', type: 'minmax', granularity: 3 },
      },
      {
        label: 'set',
        idx: {
          name: 'idx_status',
          expression: 'status',
          type: 'set',
          maxRows: 100,
          granularity: 2,
        },
      },
      {
        label: 'bloom_filter',
        idx: { name: 'idx_email', expression: 'email', type: 'bloom_filter', granularity: 1 },
      },
      {
        label: 'bloom_filter with falsePositiveRate',
        idx: {
          name: 'idx_email_tuned',
          expression: 'email',
          type: 'bloom_filter',
          falsePositiveRate: 0.01,
          granularity: 1,
        },
      },
      {
        label: 'tokenbf_v1',
        idx: {
          name: 'idx_body',
          expression: 'body',
          type: 'tokenbf_v1',
          sizeBytes: 10240,
          hashFunctions: 3,
          randomSeed: 0,
          granularity: 1,
        },
      },
      {
        label: 'ngrambf_v1',
        idx: {
          name: 'idx_name',
          expression: 'name',
          type: 'ngrambf_v1',
          ngramSize: 3,
          sizeBytes: 256,
          hashFunctions: 2,
          randomSeed: 0,
          granularity: 1,
        },
      },
    ]

    for (const { label, idx } of indexCases) {
      test(`ADD INDEX: ${label}`, async () => {
        const def = baseTable()
        await assertValidSQL(client, renderAlterAddIndex(def, idx))
      })
    }
  })

  test('ALTER TABLE — DROP INDEX', async () => {
    const def = baseTable()
    await assertValidSQL(client, renderAlterDropIndex(def, 'idx_old'))
  })

  test('ALTER TABLE — ADD PROJECTION', async () => {
    const def = baseTable()
    await assertValidSQL(
      client,
      renderAlterAddProjection(def, {
        name: 'proj_status',
        query: 'SELECT status, count() GROUP BY status',
      })
    )
  })

  test('ALTER TABLE — DROP PROJECTION', async () => {
    const def = baseTable()
    await assertValidSQL(client, renderAlterDropProjection(def, 'proj_old'))
  })

  test('ALTER TABLE — MODIFY SETTING', async () => {
    const def = baseTable()
    await assertValidSQL(client, renderAlterModifySetting(def, 'index_granularity', 4096))
  })

  test('ALTER TABLE — RESET SETTING', async () => {
    const def = baseTable()
    await assertValidSQL(client, renderAlterResetSetting(def, 'index_granularity'))
  })

  test('ALTER TABLE — MODIFY TTL', async () => {
    const def = baseTable()
    await assertValidSQL(client, renderAlterModifyTTL(def, 'created_at + INTERVAL 30 DAY'))
  })

  test('ALTER TABLE — REMOVE TTL', async () => {
    const def = baseTable()
    await assertValidSQL(client, renderAlterModifyTTL(def, undefined))
  })

  describe('planDiff — migration plans', () => {
    test('new table creation', async () => {
      const newDef = baseTable({ name: 'new_events' })
      const plan = planDiff([], [newDef])
      expect(plan.operations.length).toBeGreaterThan(0)
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })

    test('table drop', async () => {
      const oldDef = baseTable({ name: 'old_events' })
      const plan = planDiff([oldDef], [])
      expect(plan.operations.length).toBeGreaterThan(0)
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })

    test('additive changes — add columns + indexes + settings', async () => {
      const oldDef = baseTable({ name: 'events' })
      const newDef = baseTable({
        name: 'events',
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'name', type: 'String' },
          { name: 'created_at', type: 'DateTime' },
        ],
        indexes: [
          { name: 'idx_ts', expression: 'created_at', type: 'minmax', granularity: 3 },
        ],
        settings: { index_granularity: 4096 },
      })
      const plan = planDiff([oldDef], [newDef])
      expect(plan.operations.length).toBeGreaterThan(0)
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })

    test('destructive changes — drop columns + indexes', async () => {
      const oldDef = baseTable({
        name: 'events',
        columns: [
          { name: 'id', type: 'UInt64' },
          { name: 'obsolete', type: 'String' },
          { name: 'created_at', type: 'DateTime' },
        ],
        indexes: [
          { name: 'idx_ts', expression: 'created_at', type: 'minmax', granularity: 3 },
        ],
      })
      const newDef = baseTable({
        name: 'events',
        columns: [{ name: 'id', type: 'UInt64' }],
      })
      const plan = planDiff([oldDef], [newDef])
      expect(plan.operations.length).toBeGreaterThan(0)
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })

    test('structural recreate — engine change triggers drop + create', async () => {
      const oldDef = baseTable({ name: 'events', engine: 'MergeTree()' })
      const newDef = baseTable({ name: 'events', engine: 'ReplacingMergeTree()' })
      const plan = planDiff([oldDef], [newDef])
      expect(plan.operations.length).toBe(2)
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })

    test('view modification', async () => {
      const oldView = view({
        database: 'default',
        name: 'events_view',
        as: 'SELECT 1 AS x',
      })
      const newView = view({
        database: 'default',
        name: 'events_view',
        as: 'SELECT 1 AS x, 2 AS y',
      })
      const plan = planDiff([oldView], [newView])
      expect(plan.operations.length).toBe(2)
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })

    test('materialized view modification', async () => {
      const oldMV = materializedView({
        database: 'default',
        name: 'events_mv',
        to: { database: 'default', name: 'events_target' },
        as: 'SELECT id FROM default.source',
      })
      const newMV = materializedView({
        database: 'default',
        name: 'events_mv',
        to: { database: 'default', name: 'events_target' },
        as: 'SELECT id, name FROM default.source',
      })
      const plan = planDiff([oldMV], [newMV])
      expect(plan.operations.map((op) => op.type)).toEqual(['alter_materialized_view_modify_query'])
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })

    test('dictionary structural change — CREATE OR REPLACE', async () => {
      const oldDict = dictionary({
        database: 'default',
        name: 'plan_dict',
        attributes: [{ name: 'id', type: 'UInt64' }, { name: 'name', type: 'String' }],
        primaryKey: ['id'],
        source: "FILE(path '/dev/null' format 'CSV')",
        layout: 'FLAT()',
        lifetime: '300',
      })
      const newDict = dictionary({
        database: 'default',
        name: 'plan_dict',
        attributes: [{ name: 'id', type: 'UInt64' }, { name: 'name', type: 'String' }],
        primaryKey: ['id'],
        source: "FILE(path '/dev/null' format 'CSV')",
        layout: 'FLAT()',
        lifetime: '600',
      })
      const plan = planDiff([oldDict], [newDict])
      expect(plan.operations.length).toBe(1)
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })

    test('dictionary drop', async () => {
      const oldDict = dictionary({
        database: 'default',
        name: 'plan_dict_drop',
        attributes: [{ name: 'id', type: 'UInt64' }],
        primaryKey: ['id'],
        source: "FILE(path '/dev/null' format 'CSV')",
        layout: 'FLAT()',
        lifetime: '300',
      })
      const plan = planDiff([oldDict], [])
      expect(plan.operations.length).toBe(1)
      expect(plan.operations[0]?.type).toBe('drop_dictionary')
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })

    test('CREATE DATABASE', async () => {
      const newDef = table({
        database: 'analytics',
        name: 'events',
        columns: [{ name: 'id', type: 'UInt64' }],
        engine: 'MergeTree()',
        primaryKey: ['id'],
        orderBy: ['id'],
      })
      const plan = planDiff([], [newDef])
      const dbOps = plan.operations.filter((op) => op.type === 'create_database')
      expect(dbOps.length).toBe(1)
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })

    test('multiple operations in one plan', async () => {
      const oldDefs = [baseTable({ name: 'users' }), baseTable({ name: 'events' })]
      const newDefs = [
        baseTable({
          name: 'users',
          columns: [
            { name: 'id', type: 'UInt64' },
            { name: 'email', type: 'String' },
          ],
        }),
        baseTable({
          name: 'events',
          columns: [
            { name: 'id', type: 'UInt64' },
            { name: 'created_at', type: 'DateTime' },
          ],
        }),
        baseTable({ name: 'sessions' }),
      ]
      const plan = planDiff(oldDefs, newDefs)
      expect(plan.operations.length).toBeGreaterThan(0)
      for (const op of plan.operations) {
        await assertValidSQL(client, op.sql)
      }
    })
  })

  afterAll(async () => {
    await client.close()
  })
}, { timeout: 60_000 })
