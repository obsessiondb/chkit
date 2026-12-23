import { describe, expect, test } from 'bun:test'

import destructiveOperationsFixture from '../../../../../test/fixtures/destructive-operations.json'
import fixture from '../../../../../test/fixtures/statement-operations.json'
import {
  collectDestructiveOperations,
  extractExecutableStatements,
  extractMigrationOperationSummaries,
  extractStatementOperations,
  findNonSelectBarriers,
  type MigrationOperationSummary,
  isSelectStatement,
  rejectionRunsNothing,
} from '../../runtime/safety-markers.js'

describe('extractExecutableStatements', () => {
  test('splits simple statement batches', () => {
    const sql = `
      CREATE TABLE app.events (id UInt64);
      ALTER TABLE app.events ADD COLUMN name String;
    `

    expect(extractExecutableStatements(sql)).toEqual([
      'CREATE TABLE app.events (id UInt64);',
      'ALTER TABLE app.events ADD COLUMN name String;',
    ])
  })

  test('does not split on semicolons inside quoted strings', () => {
    const sql = `
      INSERT INTO app.logs (message) VALUES ('first;second');
      INSERT INTO app.logs (message) VALUES ("third;fourth");
      INSERT INTO app.logs (message) VALUES ('it''s;fine');
    `

    expect(extractExecutableStatements(sql)).toEqual([
      "INSERT INTO app.logs (message) VALUES ('first;second');",
      'INSERT INTO app.logs (message) VALUES ("third;fourth");',
      "INSERT INTO app.logs (message) VALUES ('it''s;fine');",
    ])
  })

  test('does not split on semicolons in backtick identifiers or block comments', () => {
    const sql = `
      /* migration metadata ; keep as comment */
      ALTER TABLE app.events ADD COLUMN \`semi;name\` String;
      /* another ; comment */ ALTER TABLE app.events DROP COLUMN IF EXISTS old_col;
    `

    expect(extractExecutableStatements(sql)).toEqual([
      '/* migration metadata ; keep as comment */\n      ALTER TABLE app.events ADD COLUMN `semi;name` String;',
      '/* another ; comment */ ALTER TABLE app.events DROP COLUMN IF EXISTS old_col;',
    ])
  })

  test('extractMigrationOperationSummaries defaults mode to sync and beforeRetry to null', () => {
    const sql = `
      -- operation: create_table key=table:app.events risk=safe
      CREATE TABLE app.events (id UInt64) ENGINE = MergeTree() ORDER BY id;
    `

    expect(extractMigrationOperationSummaries(sql)).toEqual([
      {
        type: 'create_table',
        key: 'table:app.events',
        risk: 'safe',
        mode: 'sync',
        beforeRetry: null,
        summary: 'create_table key=table:app.events risk=safe',
      },
    ])
  })

  test('extractMigrationOperationSummaries parses mode=async', () => {
    const sql = `
      -- operation: load_table_data key=table:app.events risk=caution mode=async
      INSERT INTO app.events SELECT * FROM s3('https://example.com/file.parquet','Parquet');
    `

    expect(extractMigrationOperationSummaries(sql)).toEqual([
      {
        type: 'load_table_data',
        key: 'table:app.events',
        risk: 'caution',
        mode: 'async',
        beforeRetry: null,
        summary:
          'load_table_data key=table:app.events risk=caution mode=async',
      },
    ])
  })

  test('extractMigrationOperationSummaries parses mode=barrier and a before-retry line after a warning', () => {
    const sql = [
      '-- operation: cutover_wait_for_inserts key=table:app.t:cutover:mirror_barrier risk=safe mode=barrier',
      'SELECT query_id FROM system.processes;',
      '-- operation: exchange_tables key=table:app.t risk=caution',
      "-- before-retry: SELECT throwIf(1, 'swapped')",
      '-- Warning: Check first.',
      'EXCHANGE TABLES app.t AND app.s;',
    ].join('\n')

    expect(extractMigrationOperationSummaries(sql).map(({ type, mode, beforeRetry }) => ({ type, mode, beforeRetry }))).toEqual([
      { type: 'cutover_wait_for_inserts', mode: 'barrier', beforeRetry: null },
      { type: 'exchange_tables', mode: 'sync', beforeRetry: "SELECT throwIf(1, 'swapped')" },
    ])
  })

  test('extractMigrationOperationSummaries parses before-retry SQL attached to an operation', () => {
    const sql = `
      -- operation: load_table_data key=table:app.events risk=caution mode=async
      -- before-retry: TRUNCATE TABLE app.events SETTINGS max_table_size_to_drop = 0;
      INSERT INTO app.events SELECT * FROM s3('…','Parquet');
    `

    const ops = extractMigrationOperationSummaries(sql)
    expect(ops).toHaveLength(1)
    expect(ops[0]?.beforeRetry).toBe(
      'TRUNCATE TABLE app.events SETTINGS max_table_size_to_drop = 0',
    )
  })

  test('extractMigrationOperationSummaries does not pick up before-retry separated by SQL', () => {
    const sql = `
      -- operation: load_table_data key=table:app.events risk=caution mode=async
      INSERT INTO app.events SELECT 1;
      -- before-retry: TRUNCATE TABLE app.events;
    `

    // The before-retry line comes AFTER an executable statement — that's
    // for a different (later) operation, not this one. This operation's
    // beforeRetry should be null.
    const ops = extractMigrationOperationSummaries(sql)
    expect(ops).toHaveLength(1)
    expect(ops[0]?.beforeRetry).toBeNull()
  })

  test('extractMigrationOperationSummaries handles mixed sync + async ops', () => {
    const sql = `
      -- operation: truncate_table key=table:app.events risk=caution
      TRUNCATE TABLE app.events;
      -- operation: load_table_data key=table:app.events risk=caution mode=async
      INSERT INTO app.events SELECT 1;
    `

    const ops = extractMigrationOperationSummaries(sql)
    expect(ops.map((op) => ({ type: op.type, mode: op.mode }))).toEqual([
      { type: 'truncate_table', mode: 'sync' },
      { type: 'load_table_data', mode: 'async' },
    ])
  })

  test('extractMigrationOperationSummaries treats unrecognized mode as sync (forward-compat)', () => {
    const sql = `
      -- operation: load_table_data key=table:app.events risk=caution mode=batched
      INSERT INTO app.events SELECT 1;
    `

    // Forward compat: a future mode value an older chkit doesn't know about
    // should fall back to sync execution rather than silently dropping the op.
    const ops = extractMigrationOperationSummaries(sql)
    expect(ops).toHaveLength(1)
    expect(ops[0]?.mode).toBe('sync')
  })

  test('extractMigrationOperationSummaries keeps a key with spaces, so later operations stay aligned', () => {
    const sql = `
      -- operation: create_table key=table:app.my events risk=safe
      CREATE TABLE app.\`my events\` (id UInt64) ENGINE = MergeTree() ORDER BY id;
      -- operation: create_view key=view:app.v1 risk=safe
      CREATE VIEW app.v1 AS SELECT id FROM app.\`my events\`;
    `

    // migrate pairs the n-th summary with the n-th statement; a summary lost to
    // the space would make it wait for v1 right after creating the table.
    expect(extractMigrationOperationSummaries(sql).map((op) => `${op.type} ${op.key} ${op.risk}`)).toEqual([
      'create_table table:app.my events safe',
      'create_view view:app.v1 safe',
    ])
  })

  test('ignores full-line comments while preserving executable statements', () => {
    const sql = `
      -- operation: alter_table_drop_column key=table:app.events:column:old_col risk=danger
      -- sql: ALTER TABLE app.events DROP COLUMN old_col;
      ALTER TABLE app.events DROP COLUMN IF EXISTS old_col;
    `

    expect(extractExecutableStatements(sql)).toEqual([
      'ALTER TABLE app.events DROP COLUMN IF EXISTS old_col;',
    ])
  })
})

describe('collectDestructiveOperations (defense-in-depth for unmarked SQL)', () => {
  const cases: Array<[string, string, string]> = [
    ['drop table', 'DROP TABLE default.events;', 'drop_table'],
    ['drop table if exists', 'DROP TABLE IF EXISTS default.events;', 'drop_table'],
    ['alter drop column', 'ALTER TABLE default.events DROP COLUMN email;', 'alter_table_drop_column'],
    ['truncate', 'TRUNCATE TABLE default.events;', 'truncate_table'],
    ['drop view', 'DROP VIEW default.events_v;', 'drop_view'],
    ['drop materialized view', 'DROP MATERIALIZED VIEW default.events_mv;', 'drop_materialized_view'],
    ['drop dictionary', 'DROP DICTIONARY default.users_dict;', 'drop_dictionary'],
    ['detach', 'DETACH TABLE default.events;', 'detach'],
    ['drop database', 'DROP DATABASE analytics;', 'drop_database'],
  ]
  for (const [label, sql, type] of cases) {
    test(`flags ${label}`, () => {
      const found = collectDestructiveOperations('m.sql', sql)
      expect(found.map((f) => f.type)).toContain(type)
    })
  }

  test('does NOT flag a commented-out destructive statement', () => {
    const sql = `-- DROP TABLE default.events;\n-- operation: create_table key=default.events risk=safe\nCREATE TABLE default.events (id UInt64) ENGINE = MergeTree ORDER BY id;`
    expect(collectDestructiveOperations('m.sql', sql)).toEqual([])
  })

  // #642: every comment form ClickHouse reads, plus string literals and quoted
  // names, is text the scan must not read as SQL.
  const ignored: Array<[string, string]> = [
    ['a // comment', '// DROP TABLE default.events\nSELECT 1;'],
    ['a # comment', '# DROP TABLE default.events\nSELECT 1;'],
    ['a #! comment', '#! DROP TABLE default.events\nSELECT 1;'],
    ['a block comment', '/* DROP TABLE default.events */ SELECT 1;'],
    ['a nested block comment', '/* a /* b */ TRUNCATE TABLE default.events */ SELECT 1;'],
    ['a // comment after code', 'SELECT 1 // DROP TABLE default.events\n;'],
    ['a string literal', "INSERT INTO default.log VALUES ('DROP TABLE default.events');"],
    ['a heredoc', 'SELECT $x$DETACH TABLE default.events$x$;'],
    ['a backtick-quoted name', 'SELECT 1 AS `DROP TABLE default.events`;'],
    ['a double-quoted name', 'SELECT 1 AS "ALTER TABLE t DROP COLUMN c";'],
  ]
  for (const [label, sql] of ignored) {
    test(`does NOT flag a destructive statement inside ${label}`, () => {
      expect(collectDestructiveOperations('m.sql', sql)).toEqual([])
    })
  }

  const flagged: Array<[string, string, string, string]> = [
    ['a block comment between the keywords', 'DROP /* hand-written */ TABLE default.events;', 'drop_table', 'default.events'],
    ['an empty block comment between the keywords', 'DROP/**/TABLE default.events;', 'drop_table', 'default.events'],
    ['a line comment between the keywords', 'ALTER TABLE default.events DROP // why\nCOLUMN email;', 'alter_table_drop_column', 'default.events'],
    ['a # comment between the keywords', 'TRUNCATE # all of it\nTABLE default.events;', 'truncate_table', 'default.events'],
    ['a comment before it', '// cleanup\nDROP TABLE default.events;', 'drop_table', 'default.events'],
    ['a comment naming another table before it', '/* TABLE default.wrong */ DROP TABLE default.events;', 'drop_table', 'default.events'],
    ['a comment and a string around it', "DROP TABLE default.events /* 'x */ -- y\n;", 'drop_table', 'default.events'],
    ['a quoted name', 'DETACH TABLE `events`;', 'detach', 'events'],
    // ClickHouse reads U+2018...U+2019 as a string, so the ASCII quotes inside are text;
    // the chkit lexer does not, and pairs them across the DROP.
    [
      'Unicode-quoted strings holding ASCII quotes around it',
      "ALTER TABLE t COMMENT COLUMN x ‘it's’, DROP COLUMN y, COMMENT COLUMN z ‘it's’;",
      'alter_table_drop_column',
      't',
    ],
    ['a Unicode-quoted string holding a comment opener before it', 'ALTER TABLE t COMMENT COLUMN x ‘/*’, DROP COLUMN y;', 'alter_table_drop_column', 't'],
  ]
  for (const [label, sql, type, key] of flagged) {
    test(`flags a destructive statement with ${label}`, () => {
      const markers = collectDestructiveOperations('20260101_handwritten.sql', sql)
      expect(markers.map((marker) => [marker.type, marker.key])).toEqual([[type, key]])
    })
  }

  test('flags only the real statement after a commented-out one', () => {
    const sql = 'SELECT 1 /* DROP TABLE default.a */; # DROP TABLE default.b\nTRUNCATE TABLE default.events;'
    const found = collectDestructiveOperations('m.sql', sql)
    expect(found.map((f) => f.type)).toEqual(['truncate_table'])
    expect(found[0]?.summary).toBe('unmarked destructive SQL: # DROP TABLE default.b\nTRUNCATE TABLE default.events;')
  })

  test('does NOT flag a non-destructive migration', () => {
    const sql = `CREATE TABLE default.events (id UInt64) ENGINE = MergeTree ORDER BY id;\nINSERT INTO default.events SELECT * FROM s3('...');`
    expect(collectDestructiveOperations('m.sql', sql)).toEqual([])
  })

  test('does NOT flag the truncate() math function (only TRUNCATE TABLE/DATABASE statements)', () => {
    expect(collectDestructiveOperations('m.sql', 'INSERT INTO default.t SELECT truncate(value) AS v FROM default.s;')).toEqual([])
    expect(collectDestructiveOperations('m.sql', 'TRUNCATE TABLE default.events;')).toHaveLength(1)
    expect(collectDestructiveOperations('m.sql', 'TRUNCATE DATABASE analytics;')).toHaveLength(1)
  })

  test('synthesizes a danger marker (key + preview) for unmarked DROP COLUMN', () => {
    const sql = 'ALTER TABLE default.events DROP COLUMN email;'
    const markers = collectDestructiveOperations('20260101_handwritten.sql', sql)
    expect(markers).toHaveLength(1)
    const marker = markers[0]
    expect(marker?.type).toBe('alter_table_drop_column')
    expect(marker?.risk).toBe('danger')
    expect(marker?.key).toBe('default.events')
    expect(marker?.warningCode).toBe('drop_column_irreversible')
    expect(marker?.summary).toContain('DROP COLUMN')
  })

  test('synthesizes a danger marker (key + preview) for a hand-written DROP DICTIONARY', () => {
    const sql = 'DROP DICTIONARY default.users_dict;'
    const markers = collectDestructiveOperations('20260101_handwritten.sql', sql)
    expect(markers).toHaveLength(1)
    const marker = markers[0]
    expect(marker?.type).toBe('drop_dictionary')
    expect(marker?.risk).toBe('danger')
    expect(marker?.key).toBe('default.users_dict')
    expect(marker?.warningCode).toBe('drop_dictionary_dependency_break')
    expect(marker?.summary).toContain('DROP DICTIONARY')
  })
})

describe('collectDestructiveOperations (#888)', () => {
  for (const { name, sql, operations } of destructiveOperationsFixture.cases) {
    test(name, () => {
      const found = collectDestructiveOperations('m.sql', sql)
      expect(found.map(({ type, key, summary, warningCode }) => ({ type, key, summary, warningCode }))).toEqual(operations)
    })
  }
})

describe('collectDestructiveOperations table-recreate warning (#23)', () => {
  test('a drop+create of the same table gets the distinct recreate warning', () => {
    // What the planner emits for an engine/ORDER BY/PRIMARY KEY/PARTITION BY/
    // UNIQUE KEY change: drop_table then create_table for the SAME key.
    const sql = [
      '-- operation: drop_table key=table:default.events risk=danger',
      'DROP TABLE IF EXISTS default.events;',
      '-- operation: create_table key=table:default.events risk=safe',
      'CREATE TABLE default.events (id UInt64) ENGINE = MergeTree ORDER BY id;',
    ].join('\n')

    const markers = collectDestructiveOperations('20260101_recreate.sql', sql)
    expect(markers).toHaveLength(1)
    const marker = markers[0]
    expect(marker?.type).toBe('drop_table')
    expect(marker?.warningCode).toBe('table_recreate_data_loss')
    expect(marker?.impact).toContain('ALL ROWS')
  })

  test('a plain drop (no matching create) keeps the generic drop warning', () => {
    const sql = [
      '-- operation: drop_table key=table:default.old_events risk=danger',
      'DROP TABLE IF EXISTS default.old_events;',
    ].join('\n')

    const markers = collectDestructiveOperations('20260101_drop.sql', sql)
    expect(markers).toHaveLength(1)
    expect(markers[0]?.warningCode).toBe('drop_table_data_loss')
  })

  test('a planner-emitted drop_dictionary gets the dependency-break warning', () => {
    const sql = [
      '-- operation: drop_dictionary key=dictionary:default.users_dict risk=danger',
      'DROP DICTIONARY IF EXISTS default.users_dict;',
    ].join('\n')

    const markers = collectDestructiveOperations('20260101_drop_dict.sql', sql)
    expect(markers).toHaveLength(1)
    const marker = markers[0]
    expect(marker?.type).toBe('drop_dictionary')
    expect(marker?.warningCode).toBe('drop_dictionary_dependency_break')
  })

  test('dropping one table while creating a different one is not a recreate', () => {
    const sql = [
      '-- operation: drop_table key=table:default.old_events risk=danger',
      'DROP TABLE IF EXISTS default.old_events;',
      '-- operation: create_table key=table:default.new_events risk=safe',
      'CREATE TABLE default.new_events (id UInt64) ENGINE = MergeTree ORDER BY id;',
    ].join('\n')

    const markers = collectDestructiveOperations('20260101_swap.sql', sql)
    expect(markers).toHaveLength(1)
    expect(markers[0]?.warningCode).toBe('drop_table_data_loss')
  })
})

describe('isSelectStatement (#634)', () => {
  const selects = [
    "SELECT query_id FROM system.processes WHERE query_kind IN ('Insert', 'AsyncInsertFlush');",
    'select 1',
    '  /* note */ -- line\n( (SELECT 1) ) UNION ALL (SELECT 2);',
    '// note\nWITH 1 AS x SELECT x;',
    '# note\nWITH x AS (SELECT 1), y AS (SELECT 2) SELECT * FROM x;',
    'WITH (SELECT 1) AS x SELECT x',
    '(WITH 1 AS x SELECT x);',
    'WITH 1 AS x SELECT `insert` FROM t',
    'SELECT * FROM (SELECT 1 AS insert, 2 AS parallel)',
    "SELECT query_id FROM system.processes AS insert WHERE query_kind = 'Insert'",
    'WITH 1 AS insert SELECT insert.x FROM t AS insert',
    "FROM system.processes SELECT query_id WHERE query_kind = 'Insert';",
  ]
  const others = [
    'CREATE TABLE default.t (id UInt64) ENGINE = MergeTree ORDER BY id;',
    'EXCHANGE TABLES default.a AND default.b;',
    'INSERT INTO default.t SELECT 1;',
    'WITH 1 AS x INSERT INTO default.t SELECT x;',
    'with 1 as x insert into default.t values (1);',
    '(WITH 1 AS x INSERT INTO default.t SELECT x)',
    'SELECT 1 PARALLEL WITH CREATE TABLE default.t (id UInt64) ENGINE = MergeTree ORDER BY id;',
    '(SELECT 1) parallel /* c */ with DROP TABLE default.t',
    'WITH 1 AS x SELECT x PARALLEL WITH DROP TABLE default.t',
    '`SELECT` 1',
    "'SELECT'",
    'EXPLAIN SELECT 1',
    'FROM default.t SELECT 1 PARALLEL WITH DROP TABLE default.t',
    'SHOW PROCESSLIST',
    '/* SELECT */ DROP TABLE default.t',
    '',
  ]

  for (const statement of selects) {
    test(`a SELECT: ${JSON.stringify(statement)}`, () => {
      expect(isSelectStatement(statement)).toBe(true)
    })
  }
  for (const statement of others) {
    test(`not a SELECT: ${JSON.stringify(statement)}`, () => {
      expect(isSelectStatement(statement)).toBe(false)
    })
  }
})

describe('findNonSelectBarriers (#634)', () => {
  test('lists the statements marked mode=barrier that are not a SELECT, by position', () => {
    const sql = [
      '-- operation: create_table key=table:default.a risk=safe',
      'CREATE TABLE default.a (id UInt64) ENGINE = MergeTree ORDER BY id;',
      '-- operation: cutover_wait_for_inserts key=table:default.a:cutover:mirror_barrier risk=safe mode=barrier',
      "SELECT query_id FROM system.processes WHERE query_kind = 'Insert';",
      '-- operation: create_table key=table:default.b risk=safe mode=barrier',
      'CREATE TABLE default.b (id UInt64) ENGINE = MergeTree ORDER BY id;',
      '-- operation: exchange_tables key=table:default.a risk=caution mode=barrier',
      'EXCHANGE TABLES default.a AND default.b;',
      '',
    ].join('\n')

    expect(findNonSelectBarriers(extractExecutableStatements(sql), extractMigrationOperationSummaries(sql))).toEqual([
      {
        index: 2,
        statement: 'CREATE TABLE default.b (id UInt64) ENGINE = MergeTree ORDER BY id;',
        summary: 'create_table key=table:default.b risk=safe mode=barrier',
      },
      {
        index: 3,
        statement: 'EXCHANGE TABLES default.a AND default.b;',
        summary: 'exchange_tables key=table:default.a risk=caution mode=barrier',
      },
    ])
  })

  test('ignores statements without the barrier mode', () => {
    const sql =
      '-- operation: create_table key=table:default.a risk=safe mode=async\n' +
      'CREATE TABLE default.a (id UInt64) ENGINE = MergeTree ORDER BY id;\n' +
      'DROP TABLE default.b;\n'
    expect(findNonSelectBarriers(extractExecutableStatements(sql), extractMigrationOperationSummaries(sql))).toEqual([])
  })
})

// #767 (Opus review): only a SELECT or an INSERT applies nothing before its
// pipeline starts; every other statement, and one that cannot be told, may.
describe('rejectionRunsNothing', () => {
  for (const statement of [
    'SELECT 1',
    '(SELECT 1)',
    'WITH x AS (SELECT 1) SELECT * FROM x',
    'INSERT INTO t SELECT * FROM s',
    "INSERT INTO t VALUES (1, 'a')",
    '-- a comment\ninsert into t select 1',
    'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x',
  ]) {
    test(`${JSON.stringify(statement)} runs nothing when rejected`, () => {
      expect(rejectionRunsNothing(statement)).toBe(true)
    })
  }
  for (const statement of [
    'ALTER TABLE t UPDATE v = v + 100 WHERE 1',
    'ALTER TABLE t DELETE WHERE 1',
    'EXCHANGE TABLES a AND b',
    'RENAME TABLE a TO b',
    'OPTIMIZE TABLE t FINAL',
    'CREATE TABLE t (x UInt8) ENGINE = MergeTree ORDER BY x',
    'INSERT INTO t SELECT 1 PARALLEL WITH ALTER TABLE t DELETE WHERE 1',
    'NOT VALID SQL',
    '',
  ]) {
    test(`${JSON.stringify(statement)} may have applied effects`, () => {
      expect(rejectionRunsNothing(statement)).toBe(false)
    })
  }
})

// test/fixtures/statement-operations.json is shared with chkit-py
// (tests/test_safety_markers.py): both ports pair the same marker with each statement.
describe('extractStatementOperations (#831)', () => {
  const fields = (op: MigrationOperationSummary | undefined) =>
    op === undefined ? null : { type: op.type, key: op.key, risk: op.risk, mode: op.mode, beforeRetry: op.beforeRetry }
  for (const { name, sql, operations, legacy } of fixture.cases) {
    test(name, () => {
      const statements = extractExecutableStatements(sql)
      expect(extractStatementOperations(sql).map(fields)).toEqual(operations)
      expect(operations).toHaveLength(statements.length)
      // What a release before #831 paired with each statement.
      const ordered = extractMigrationOperationSummaries(sql)
      expect(statements.map((_, index) => fields(ordered[index]))).toEqual(legacy === 'same' ? operations : legacy)
    })
  }

  test('an unmarked DROP TABLE before a marked statement still needs --allow-destructive', () => {
    const sql = [
      'DROP TABLE app.old;',
      '-- operation: create_table key=table:app.t risk=safe',
      'CREATE TABLE app.t (id UInt64) ENGINE = MergeTree ORDER BY id;',
    ].join('\n')
    expect(collectDestructiveOperations('m.sql', sql).map((marker) => marker.key)).toEqual(['app.old'])
  })

  test('a danger marker after a byte order mark still needs --allow-destructive', () => {
    const sql = '\ufeff-- operation: drop_table key=table:app.t risk=danger\nDROP TABLE app.t;'
    expect(collectDestructiveOperations('m.sql', sql).map((marker) => marker.type)).toEqual(['drop_table'])
  })

  test('a barrier after an unmarked statement is checked at its own statement', () => {
    const sql = [
      'INSERT INTO app.t VALUES (1);',
      '-- operation: insert_barrier key=table:app.t risk=safe mode=barrier',
      'SELECT 1 AS query_id;',
    ].join('\n')
    expect(findNonSelectBarriers(extractExecutableStatements(sql), extractStatementOperations(sql))).toEqual([])
  })
})

test('destructive retry cleanup on a marked initial SELECT requires approval', () => {
  const load = (cleanup: string, query = 'SELECT 1 AS id') => collectDestructiveOperations('m.sql', [
    '-- operation: create_table key=table:app.copy risk=safe mode=async',
    `-- before-retry: ${cleanup}`,
    `CREATE TABLE IF NOT EXISTS app.copy ENGINE = Memory AS ${query};`,
  ].join('\n'))
  expect(load('DROP TABLE IF EXISTS app.copy SYNC')[0]?.type).toBe('drop_table')
  expect(load('CREATE OR REPLACE TABLE app.copy AS app.other')[0]?.type).toBe('replace_table')
  for (const query of ['SELECT 1 AS id', '(SELECT 1 AS id)', 'FROM numbers(1) SELECT number AS id']) {
    for (const cleanup of ['/* retry */ TRUNCATE app.copy', 'TRUNCATE TABLE app.copy']) {
      expect(load(cleanup, query)[0]).toMatchObject({ type: 'truncate_table', key: 'app.copy' })
    }
  }
  expect(load('RENAME TABLE app.copy TO app.preserved')).toEqual([])
  expect(collectDestructiveOperations('m.sql', 'CREATE OR REPLACE TABLE app.copy ENGINE = Memory AS SELECT 1')).toEqual([])
})

test.each(['sync', 'async'])('destructive cleanup on a marked %s view replacement requires approval', (mode) => {
  const replace = (cleanup: string) => collectDestructiveOperations('m.sql', [
    `-- operation: create_view key=view:app.v risk=caution mode=${mode}`,
    `-- before-retry: ${cleanup}`,
    'CREATE OR REPLACE VIEW app.v AS SELECT 1 AS id;',
  ].join('\n'))
  expect(replace('DROP TABLE IF EXISTS app.v SYNC')[0]).toMatchObject({ type: 'drop_table', key: 'app.v' })
  expect(replace('TRUNCATE app.v')[0]?.type).toBe('truncate_table')
  expect(replace('RENAME TABLE app.v TO app.saved')).toEqual([])
})
