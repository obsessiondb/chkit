import { describe, expect, test } from 'bun:test'

import { canonicalizeDefinitions } from './canonical.js'
import { dictionary, materializedView, table, view } from './model.js'
import type { MigrationPlan, TableDefinition } from './model.js'
import { sameStoredSQL } from './key-clause.js'
import { planDiff } from './planner.js'
import { extractExecutableStatements } from './sql-splitter.js'
import { validateDefinitions, validateQuotedWhitespaceChanges } from './validate.js'

// The view SQL from issue #232: a `--` comment with an apostrophe between CTEs.
const ISSUE_AS = [
  'WITH people_by_email AS (SELECT person_id, company_id, arrayJoin(emails) AS email FROM brain.person_identity),',
  "-- The attendee's company: through their person record, else through the email domain.",
  'meeting_company AS (',
  '  SELECT email, company_id FROM people_by_email',
  ')',
  'SELECT email, company_id FROM meeting_company',
].join('\n')

const events = (overrides: Partial<TableDefinition> = {}) =>
  table({
    database: 'app',
    name: 'events',
    columns: [
      { name: 'id', type: 'UInt64' },
      { name: 'name', type: 'String' },
      { name: 'ts', type: 'DateTime' },
    ],
    engine: 'MergeTree()',
    primaryKey: ['id'],
    orderBy: ['id'],
    ...overrides,
  })
const appView = (name: string, as: string) => view({ database: 'app', name, as })

// The canonical text chkit versions before #232 stored: whitespace collapsed,
// comments kept.
const legacyNormalize = (sql: string) => sql.replace(/\s+/g, ' ').trim()

describe('stored SQL literal whitespace', () => {
  const ttl = (value: string) => events({ ttl: `ts + INTERVAL 1 DAY DELETE WHERE name = ${value}` })

  test.each([
    ["'A  B'", "'A B'"],
    ["'a\\'  b''c'", "'a\\' b''c'"],
    ['$$A  B$$', '$$A B$$'],
    ['$tag$A\tB$tag$', '$tag$A B$tag$'],
    ['‘A  B’', '‘A B’'],
    ['`A  B`', '`A B`'],
    ['"A  B"', '"A B"'],
    ['“A  B”', '“A B”'],
  ])('retains %s and detects the legacy spelling', (raw, collapsed) => {
    const query = `SELECT ${raw} AS s`
    const definitions = [ttl(raw), appView('v', `SELECT -- note\n  ${raw} AS s`),
      materializedView({ database: 'app', name: 'mv', to: { database: 'app', name: 'agg' }, as: query })]
    const snapshot = canonicalizeDefinitions(definitions)
    expect(snapshot).toMatchObject([{ ttl: ttl(raw).ttl }, { as: query }, { as: query }])
    expect(planDiff(snapshot, definitions).operations).toEqual([])
    expect(() => planDiff([ttl(collapsed)], [ttl(raw)])).toThrow()
    expect(operationTypes(planDiff([ttl(raw)], [ttl(collapsed)]))).toEqual(['alter_table_modify_ttl'])
    expect(operationTypes(planDiff([appView('v', `SELECT ${collapsed} AS s`)], [appView('v', query)])))
      .toEqual(['drop_view', 'create_view'])
  })

  test('a pulled query preserves both views without hiding structural edits', () => {
    const views = (as: string) => [
      appView('v', as),
      materializedView({ database: 'app', name: 'mv', to: { database: 'app', name: 'sink' }, as }),
    ] as const
    const query = (value: string) => `SELECT id, val FROM app.src WHERE val = '${value}'`
    const compact = 'SELECT id,val FROM app.src WHERE id>0'
    const pulled = 'SELECT id, val FROM app.src WHERE id > 0'
    expect(planDiff([...views(compact)], [...views(pulled)]).operations).toEqual([])
    const before = views(query('a\\x09b'))
    const [v, mv] = views(query('a\\tb'))
    expect(planDiff([...before], [v, mv]).operations).toEqual([])
    const slash = views(query(String.raw`a\  b`))
    expect(planDiff([...slash], [...views(query(String.raw`a\\\x20\x20b`))]).operations).toEqual([])
    expect(planDiff([...slash], [...views(query('a  b'))]).operations.map((op) => op.sql)).toEqual([
      'DROP VIEW IF EXISTS app.v;',
      `ALTER TABLE app.mv MODIFY QUERY\n${query('a  b')};`,
      `CREATE VIEW IF NOT EXISTS app.v AS\n${query('a  b')};`,
    ])
    expect(planDiff([mv], [views(query('x').replace("'x'", '‘a;  b’'))[1]]).operations.map((op) => op.sql))
      .toEqual([`ALTER TABLE app.mv MODIFY QUERY\n${query('a;  b')};`])
    expect(operationTypes(planDiff([...before], [{ ...v, comment: 'v' }, { ...mv, comment: 'mv' }])))
      .toEqual(['alter_table_modify_comment', 'alter_table_modify_comment'])
    expect(operationTypes(planDiff([before[0]], [{ ...v, sqlSecurity: 'DEFINER' }])))
      .toEqual(['drop_view', 'create_view'])
    expect(operationTypes(planDiff([before[1]], [{ ...mv, to: { database: 'app', name: 'other' } }])))
      .toEqual(['drop_materialized_view', 'create_materialized_view'])
    for (const [left, right] of [
      [v.as, query('a\\nb')], [v.as, query('a  b')], [v.as, query('a\\\\tb')],
      ["SELECT ('a\\x09b',1)::String", "SELECT ('a\\tb',1)::String"],
      ["SELECT '\\q'", "SELECT '\\\\q'"], [compact, compact.replace('>0', '>1')],
      [compact, compact.replace('id>0', '(id>0)')], [compact, compact.replace('id>0', '`id`>0')],
      ['SELECT id!=0', 'SELECT id! =0'],
    ] as const) {
      const ops = planDiff([...views(left)], [...views(right)]).operations
      expect(ops.map(op => op.type).sort()).toEqual(['alter_materialized_view_modify_query', 'create_view', 'drop_view'])
      expect(ops.every(op => op.risk === 'caution')).toBe(true)
    }
  })

  test('guards newly expanded values even alongside deliberate edits to retention', () => {
    const previous = ttl("'A B'")
    const next = (rule: string) => events({ ttl: rule })
    for (const rule of [
      "ts + INTERVAL 7 DAY DELETE WHERE name = 'A  B'",
      "ts + INTERVAL 1 DAY DELETE WHERE name = 'A  B', ts + INTERVAL 7 DAY DELETE",
      "ts + INTERVAL 7 DAY DELETE WHERE lower(name) = 'A  B'",
    ]) {
      expect(() => planDiff([previous], [next(rule)])).toThrow()
    }
    for (const [before, after] of [
      [previous, next("ts + INTERVAL 7 DAY DELETE WHERE name = 'A B'")],
      [previous, ttl("'C  D'")],
      [previous, ttl("'A\\x20\\x20B'")],
      [ttl("'A B' OR name = 'A  B'"), ttl("'A  B'")],
      [ttl("'old' /* 'A B' */"), ttl("'A  B'")],
    ] as const) {
      expect(operationTypes(planDiff([before], [after]))).toEqual(['alter_table_modify_ttl'])
    }
  })

  test('comment markers, separators and escapes in every quote form stay inside the statement', () => {
    const value = "$q$a;--  b\n\\t$q$"
    const query = `SELECT ${value}, ‘it's;--  \\t’ AS “c;--  d”, 'a  b' /* gone */ AS \`x  y\``
    const plan = planDiff([ttl("'old'")], [ttl(value), appView('v', query)])
    expect(sqlOf(plan, 'alter_table_modify_ttl')).toEndWith(`WHERE name = ${value};`)
    expect(extractExecutableStatements(renderMigrationBody(plan))).toEqual(plan.operations.map(op => op.sql))
    expect(sqlOf(plan, 'create_view')).toContain(`${value}, 'it\\'s;--  \\\\t' AS \`c;--  d\`, 'a  b' AS \`x  y\``)
  })

  test('leaves incomplete and invalid SQL intact for ClickHouse to diagnose', () => {
    const invalid = planDiff([], [appView('v', 'SELECT x‘41’, b‘01’')])
    expect(sqlOf(invalid, 'create_view')).toEndWith("SELECT x '41', b '01';")
    for (const text of ["'a  b", "‘a  b", '/* a  b', "'\\xZZ  b'", "'a  b  ", '#\n, 2']) {
      expect(canonicalizeDefinitions([appView('v', `SELECT ${text}`)])[0]).toMatchObject({ as: `SELECT ${text}` })
    }
  })

  test.each(["'A  B'", "'A\tB'", "'A\nB'", '$$A  B$$', '$q$A\tB$q$', '‘a;--  b’', "'A\\x20\\x20B'"])(
    'preserves %s in checks, indexes, projections and dictionary sources',
    (literal) => {
      const definitions = (value: string) => [
        events({
          constraints: [{ name: 'c', check: `name  != /* note */ ${value}` }],
          indexes: [{ name: 'i', type: 'minmax', expression: `name = ${value}`, granularity: 1 }],
          projections: [
            { name: 'p', query: `SELECT id, name = ${value} AS matched ORDER BY id` },
            { name: 'pi', index: `(id, name = ${value})`, type: 'basic' },
          ],
        }),
        dictionary({
          database: 'app', name: 'names', attributes: [{ name: 'id', type: 'UInt64' }],
          primaryKey: ['id'], source: `CLICKHOUSE(QUERY ${value})`, layout: 'HASHED()', lifetime: '0',
        }),
      ]
      const current = definitions(literal)
      const rendered = literal.startsWith('‘') ? "'a;--  b'" : literal
      expect(planDiff(canonicalizeDefinitions(current), current).operations).toEqual([])
      for (const previous of [[], definitions("'old'")]) {
        const plan = planDiff(previous, current)
        const statements = extractExecutableStatements(renderMigrationBody(plan))
        expect(statements).toEqual(plan.operations.map(op => op.sql))
        const sql = statements.join('\n')
        expect(sql).toContain(`CHECK name != ${rendered}`)
        expect(sql).toContain(`(name = ${rendered}) TYPE minmax`)
        expect(sql).toContain(`SELECT id, name = ${rendered} AS matched`)
        expect(sql).toContain(`INDEX (id, name = ${rendered}) TYPE basic`)
        expect(sql).toContain(`SOURCE(CLICKHOUSE(QUERY ${rendered}))`)
      }
    }
  )

  test('only an existing constraint with the same name needs whitespace review', () => {
    const before = events({ constraints: [{ name: 'c', assume: "name != 'A B'" }] })
    const next = (assume: string, name = 'c') => events({ constraints: [{ name, assume }] })
    const updated = next("lower(name) != 'A  B'")
    expect(validateQuotedWhitespaceChanges([before], [updated])).toMatchObject([{ code: 'ambiguous_constraint_whitespace' }])
    expect(() => planDiff([before], [updated])).toThrow()
    for (const current of [next("name != 'C  D'"), next("name != 'A\\x20\\x20B'"), next("name != 'A  B'", 'new')]) {
      expect(operationTypes(planDiff([before], [current]))).toContain('alter_table_add_constraint')
    }
  })

  test('equivalent escapes keep genuine operations and their risk levels', () => {
    const rows = (value: string, extra: Partial<TableDefinition> = {}) => events({
      constraints: [{ name: 'ck', check: `name != ${value}` }],
      indexes: [{ name: 'i', type: 'minmax', expression: `name = ${value}`, granularity: 1 }],
      projections: [{ name: 'p', query: `SELECT id, name = ${value} AS matched ORDER BY id` }],
      ...extra,
    })
    const file = (path: string, lifetime = '0') => dictionary({
      database: 'app', name: 'names', attributes: [{ name: 'id', type: 'UInt64' }],
      primaryKey: ['id'], source: `FILE(PATH '${path}.csv' FORMAT 'CSV')`, layout: 'HASHED()', lifetime,
    })
    const old = [rows("'A\\x20\\x20B'"), file('A\\x20\\x20B')]
    const raw = [rows("'A  B'"), file('A  B')]
    const create = planDiff([], raw)
    expect(operationTypes(create)).toEqual(['create_database', 'create_table', 'create_dictionary'])
    expect(create.operations.every(op => op.risk === 'safe')).toBe(true)
    expect(sqlOf(create, 'create_dictionary')).toContain("FILE(PATH 'A  B.csv' FORMAT 'CSV')")
    expect(planDiff(old, raw).operations).toEqual([])
    const changed = planDiff(old, [rows("'A B'"), file('A B')])
    expect(changed.operations).toHaveLength(7)
    expect(changed.operations.every(op => op.risk === 'caution')).toBe(true)
    const assume = rows("'A  B'", { constraints: [{ name: 'ck', assume: "name != 'A  B'" }] })
    const adjacent = planDiff(old, [assume, file('A  B', '60')])
    expect(operationTypes(adjacent)).toEqual(['alter_table_drop_constraint', 'alter_table_add_constraint', 'create_dictionary'])
    expect(adjacent.operations.every(op => op.risk === 'caution')).toBe(true)
    expect(sqlOf(adjacent, 'alter_table_add_constraint')).toContain('ASSUME')
    expect(sqlOf(adjacent, 'create_dictionary')).toContain('LIFETIME(60)')
    expect(operationTypes(planDiff([file('A B')], [file('A\\x20\\x20B')]))).toEqual(['create_dictionary'])
    expect(() => planDiff([file('A B')], [file('A  B', '60')])).toThrow()
    const preview = (value: string) => rows(value, { constraints: [] })
    expect(operationTypes(planDiff([preview("'A B'")], [preview("'A  B'")])).sort()).toEqual([
      'alter_table_add_index', 'alter_table_add_projection', 'alter_table_drop_index', 'alter_table_drop_projection',
    ])
  })

  test('skip indexes retain materialized data across equivalent pull spellings', () => {
    const indexed = (expression: string, type: 'minmax' | 'bloom_filter' = 'minmax', granularity = 1) =>
      events({ indexes: [{ name: 'i', expression, type, granularity }] })
    for (const [before, after] of [
      ['id = TRUE', 'id = true'],
      ['id < Infinity', 'id < inf'],
      ['id != NaN', 'id != nan'],
      ['((id+1))', 'id + 1'],
    ] as const) {
      expect(planDiff([indexed(before)], [indexed(after)]).operations).toEqual([])
    }
    for (const next of [
      indexed('id = false'), indexed('id = `true`'), indexed('ts = true'),
      indexed('id = true', 'bloom_filter'), indexed('id = true', 'minmax', 2),
    ]) {
      expect(operationTypes(planDiff([indexed('id = TRUE')], [next])))
        .toEqual(['alter_table_drop_index', 'alter_table_add_index'])
    }
    expect(operationTypes(planDiff([indexed('id::UInt8 = TRUE')], [indexed('id::UInt8 = true')])))
      .toEqual(['alter_table_drop_index', 'alter_table_add_index'])
  })

  test('different token contexts compare conservatively', () => {
    const select = (expression: string) => events({ projections: [{ name: 'p', query: `SELECT ${expression} AS s` }] })
    for (const expression of ["name != 'a  b'", "name ! = 'a  b'", "name = x'61'", "name = 'a' '  b'"]) {
      expect(operationTypes(planDiff([select("name = 'a\\x20\\x20b'")], [select(expression)])))
        .toEqual(['alter_table_drop_projection', 'alter_table_add_projection'])
    }
    expect(operationTypes(planDiff([select("`n\\x61me` = 'a\\x20\\x20b'")], [select("`name` = 'a  b'")])))
      .toEqual(['alter_table_drop_projection', 'alter_table_add_projection'])
    expect(operationTypes(planDiff([select("( 1 )::String = '1'")], [select("(1)::String = '1'")])))
      .toEqual(['alter_table_drop_projection', 'alter_table_add_projection'])
  })

  test('a redacted dictionary source leaves the layout and lifetime independent', () => {
    const cache = (path: string, lifetime = '0') => dictionary({
      database: 'app', name: 'labels', attributes: [{ name: 'id', type: 'UInt64' }], primaryKey: ['id'],
      source: "CLICKHOUSE(PASSWORD '[HIDDEN]')", layout: `SSD_CACHE(PATH '${path}')`, lifetime,
    })
    const raw = cache('A  B')
    const encoded = cache('A\\x20\\x20B')
    expect(planDiff([encoded], [raw]).operations).toEqual([])
    expect(planDiff([raw], [encoded]).operations).toEqual([])
    expect(() => planDiff([cache('A B')], [raw])).toThrow()
    for (const next of [cache('A B'), cache('A  B', '120')]) {
      expect(planDiff([encoded], [next]).operations).toMatchObject([{ type: 'create_dictionary', risk: 'caution' }])
    }
  })

  test('pulled comparison literals keep CHECKs, projections and both kinds of view', () => {
    const schema = (word: string, column = 'flag', alias = 'm') => {
      const check = `${column} = ${word}`
      const as = `SELECT id FROM app.src WHERE ${check}`
      return [
        events({
          columns: [{ name: 'id', type: 'UInt64' }, { name: 'flag', type: 'UInt8' }, { name: 'alt', type: 'UInt8' }],
          constraints: [{ name: 'ck', check }],
          projections: [{ name: 'p', query: `SELECT id, ${check} AS ${alias} ORDER BY id` }],
        }),
        appView('v', as),
        materializedView({ database: 'app', name: 'mv', to: { database: 'app', name: 'sink' }, as }),
      ]
    }
    const before = schema('TRUE')
    expect(planDiff(before, schema('true')).operations).toEqual([])
    for (const changed of [schema('false'), schema('true', 'alt')]) {
      expect(operationTypes(planDiff(before, changed)).sort()).toEqual([
        'alter_materialized_view_modify_query',
        'alter_table_add_constraint', 'alter_table_add_projection', 'alter_table_drop_constraint', 'alter_table_drop_projection',
        'create_view', 'drop_view',
      ])
    }
    expect(operationTypes(planDiff(before, schema('true', 'flag', 'other'))))
      .toEqual(['alter_table_drop_projection', 'alter_table_add_projection'])
  })

  test('only a bare comparison value can change literal spelling in a stored expression', () => {
    expect(sameStoredSQL('f < Infinity', 'f < inf')).toBe(true)
    expect(sameStoredSQL('f > NaN', 'f > nan')).toBe(true)
    expect(sameStoredSQL("x = 's' AND flag = TRUE", "x = 's' AND flag = true", 'literal')).toBe(false)
    for (const text of [
      'SELECT TRUE', 'SELECT id AS TRUE', 'SELECT * FROM t, TRUE', 'SELECT * FROM t TRUE',
      'SELECT flag = `TRUE`', 'SELECT flag = TRUE.id', 'SELECT flag = t.TRUE', 'SELECT flag = TRUE(id)',
      'SELECT arrayMap(x -> TRUE, a)', 'SELECT flag = TRUE::String', 'SELECT flag = (TRUE)',
      'SELECT flag = TRUE + (1', 'SELECT TRUE = flag',
    ]) expect(sameStoredSQL(text, text.replace('TRUE', 'true'))).toBe(false)
  })

  test('pull spacing preserves constraints and materialized projections', () => {
    const definitions = (gap: string) => [
      events({
        partitionBy: `id${gap}>${gap}0`,
        constraints: [{ name: 'ck', check: `id${gap}>${gap}0` }],
        projections: [{ name: 'p', query: `SELECT id,${gap}name ORDER BY id` }],
      }),
      dictionary({
        database: 'app', name: 'names', attributes: [{ name: 'id', type: 'UInt64' }],
        primaryKey: ['id'], source: `NULL${gap}()`, layout: 'HASHED()', lifetime: '0',
      }),
    ]
    expect(operationTypes(planDiff(definitions(''), definitions(' ')))).toEqual(['create_dictionary'])
    expect(operationTypes(planDiff(definitions(' '), definitions('')))).toEqual(['create_dictionary'])
    for (const [before, after] of [
      ['(1, 2)::String', '(1,2)::String'], ['1 .2', '1.2'], ['(id>0', '(id > 0'],
      ['id!=0', 'id ! = 0'], ['id>0', 'id > 1'], ['id>0', 'id >= 0'],
    ] as const) {
      expect(sameStoredSQL(before, after)).toBe(false)
    }
  })
})

describe('planDiff with SQL comments in fragments (#232)', () => {
  test('issue repro: the view renders as one complete statement', () => {
    const plan = planDiff([], [view({ database: 'brain', name: 'meeting_company', as: ISSUE_AS })])
    expect(sqlOf(plan, 'create_view')).toBe(
      'CREATE VIEW IF NOT EXISTS brain.meeting_company AS\nWITH people_by_email AS (SELECT person_id, company_id, arrayJoin(emails) AS email FROM brain.person_identity), meeting_company AS ( SELECT email, company_id FROM people_by_email ) SELECT email, company_id FROM meeting_company;'
    )
    expect(extractExecutableStatements(renderMigrationBody(plan))).toHaveLength(plan.operations.length)
  })

  test('a trailing comment no longer swallows the statement terminator', () => {
    const plan = planDiff([], [appView('a_first', 'SELECT 1 AS x\n-- trailing note'), appView('b_second', 'SELECT 2 AS y')])
    const statements = extractExecutableStatements(renderMigrationBody(plan))
    expect(statements).toHaveLength(plan.operations.length)
    expect(statements).toContain('CREATE VIEW IF NOT EXISTS app.a_first AS\nSELECT 1 AS x;')
    expect(statements).toContain('CREATE VIEW IF NOT EXISTS app.b_second AS\nSELECT 2 AS y;')
  })

  test('commented partitionBy and ttl keep CREATE TABLE complete', () => {
    const plan = planDiff(
      [],
      [
        events({ partitionBy: 'toYYYYMM(ts) -- monthly', ttl: 'ts + toIntervalDay(30) // retention' }),
        appView('v', 'SELECT 1 AS x'),
      ]
    )
    expect(extractExecutableStatements(renderMigrationBody(plan))).toHaveLength(plan.operations.length)
    expect(sqlOf(plan, 'create_table')).toEndWith(
      'PARTITION BY toYYYYMM(ts)\nPRIMARY KEY (`id`)\nORDER BY (`id`)\nTTL ts + toIntervalDay(30)\nSETTINGS index_granularity = 8192;'
    )
  })

  test('a commented ttl change renders a complete MODIFY TTL', () => {
    const plan = planDiff(
      [events({ ttl: 'ts + toIntervalDay(30)' })],
      [events({ ttl: 'ts + toIntervalDay(60) -- retention' })]
    )
    expect(plan.operations.map((op) => [op.type, op.sql])).toEqual([
      ['alter_table_modify_ttl', 'ALTER TABLE app.events MODIFY TTL ts + toIntervalDay(60);'],
    ])
  })

  test('a comment-only ttl removes the TTL instead of rendering MODIFY TTL ;', () => {
    const plan = planDiff(
      [events({ ttl: 'ts + toIntervalDay(30)' })],
      [events({ ttl: '-- ts + toIntervalDay(30)' })]
    )
    expect(plan.operations.map((op) => [op.type, op.sql])).toEqual([
      ['alter_table_modify_ttl', 'ALTER TABLE app.events REMOVE TTL;'],
    ])
  })

  test('a comment-only ttl or partitionBy canonicalizes to no clause', () => {
    const [canonical] = canonicalizeDefinitions([events({ partitionBy: '/* none yet */', ttl: '# later\n' })])
    expect(canonical).toMatchObject({ kind: 'table', partitionBy: undefined, ttl: undefined })
    const createTable = sqlOf(planDiff([], [events({ partitionBy: '/* none yet */', ttl: '# later\n' })]), 'create_table')
    expect(createTable).not.toContain('PARTITION BY')
    expect(createTable).not.toContain('TTL')
  })

  test('commented index and projection SQL renders complete ALTER statements', () => {
    const plan = planDiff(
      [events()],
      [
        events({
          indexes: [{ name: 'idx_name', expression: 'lower(name) -- note', type: 'bloom_filter', granularity: 1 }],
          projections: [{ name: 'p_recent', query: 'SELECT id -- note\nORDER BY id' }],
        }),
      ]
    )
    expect(extractExecutableStatements(renderMigrationBody(plan))).toHaveLength(plan.operations.length)
    expect(sqlOf(plan, 'alter_table_add_index')).toBe(
      'ALTER TABLE app.events ADD INDEX IF NOT EXISTS `idx_name` (lower(name)) TYPE bloom_filter GRANULARITY 1;'
    )
    expect(sqlOf(plan, 'alter_table_add_projection')).toBe(
      'ALTER TABLE app.events ADD PROJECTION IF NOT EXISTS `p_recent` (SELECT id ORDER BY id);'
    )
  })

  test('commented dictionary source, layout and lifetime render complete', () => {
    const plan = planDiff(
      [],
      [
        dictionary({
          database: 'app',
          name: 'names',
          attributes: [
            { name: 'id', type: 'UInt64' },
            { name: 'name', type: 'String' },
          ],
          primaryKey: ['id'],
          source: "CLICKHOUSE(TABLE 'events' DB 'app') -- note",
          layout: 'HASHED() /* small */',
          lifetime: '300 # seconds',
        }),
        appView('v', 'SELECT 1 AS x'),
      ]
    )
    expect(extractExecutableStatements(renderMigrationBody(plan))).toHaveLength(plan.operations.length)
    expect(sqlOf(plan, 'create_dictionary')).toContain(
      "SOURCE(CLICKHOUSE(TABLE 'events' DB 'app'))\nLAYOUT(HASHED())\nLIFETIME(300);"
    )
  })

  test('commented materialized view SQL renders complete', () => {
    const plan = planDiff(
      [],
      [
        materializedView({
          database: 'app',
          name: 'mv',
          to: { database: 'app', name: 'agg' },
          as: 'SELECT id -- per id\nFROM app.events\nGROUP BY id -- trailing',
        }),
        appView('v', 'SELECT 1 AS x'),
      ]
    )
    expect(extractExecutableStatements(renderMigrationBody(plan))).toHaveLength(plan.operations.length)
    expect(sqlOf(plan, 'create_materialized_view')).toBe(
      'CREATE MATERIALIZED VIEW IF NOT EXISTS app.mv TO app.agg AS\nSELECT id FROM app.events GROUP BY id;'
    )
  })

  test('editing only a comment plans nothing', () => {
    expect(
      planDiff([appView('v', 'SELECT a\n-- old note\nFROM app.t')], [appView('v', 'SELECT a\n-- new note\nFROM app.t')])
        .operations
    ).toEqual([])
    expect(
      planDiff([events({ ttl: 'ts + toIntervalDay(30) -- a' })], [events({ ttl: 'ts + toIntervalDay(30) -- b' })])
        .operations
    ).toEqual([])
  })
})

// planDiff canonicalizes the old definitions with the current normalizer, as
// readSnapshot does with a stored snapshot.json.
describe('planDiff against a snapshot written before #232', () => {
  test('a view cut short by a mid-query -- comment is recreated in full', () => {
    const source = 'SELECT a\n-- note\nFROM app.t'
    const plan = planDiff([appView('v', legacyNormalize(source))], [appView('v', source)])
    expect(operationTypes(plan)).toEqual(['drop_view', 'create_view'])
    expect(sqlOf(plan, 'create_view')).toBe('CREATE VIEW IF NOT EXISTS app.v AS\nSELECT a FROM app.t;')
  })

  test('a view cut short by a mid-query # comment is recreated in full', () => {
    const source = 'SELECT a # note\nFROM app.t'
    const plan = planDiff([appView('v', legacyNormalize(source))], [appView('v', source)])
    expect(operationTypes(plan)).toEqual(['drop_view', 'create_view'])
  })

  test('a materialized view cut short by a comment gets its full query', () => {
    const mv = (as: string) =>
      materializedView({ database: 'app', name: 'mv', to: { database: 'app', name: 'agg' }, as })
    const source = 'SELECT id -- per id\nFROM app.events GROUP BY id'
    const plan = planDiff([mv(legacyNormalize(source))], [mv(source)])
    expect(operationTypes(plan)).toEqual(['alter_materialized_view_modify_query'])
  })

  test('block comments and trailing comments plan nothing', () => {
    for (const source of ['SELECT /* note */\n  a\nFROM app.t', 'SELECT a FROM app.t\n-- note']) {
      expect(planDiff([appView('v', legacyNormalize(source))], [appView('v', source)]).operations).toEqual([])
    }
  })

  test('a trailing partitionBy comment does not recreate the table', () => {
    const source = 'toYYYYMM(ts)\n  -- monthly'
    expect(
      planDiff([events({ partitionBy: legacyNormalize(source) })], [events({ partitionBy: source })]).operations
    ).toEqual([])
  })
})

// #237's stored-column checks read projections, partitionBy and skip index
// expressions without their comments, as canonicalization stores them, and
// still unquote the column names that remain.
describe('column kind checks with SQL comments in fragments (#232)', () => {
  const withEphemeral = (overrides: Partial<TableDefinition>) =>
    events({
      columns: [
        { name: 'id', type: 'UInt64' },
        { name: 'ts', type: 'DateTime' },
        { name: 'raw', type: 'String', defaultKind: 'EPHEMERAL' },
      ],
      ...overrides,
    })
  // toCreateSQL validates the definition as written; planDiff, generate and
  // snapshot rebuild validate its canonical form. Both must agree.
  const codes = (def: TableDefinition): string[] => {
    const raw = validateDefinitions([def]).map((issue) => issue.code)
    expect(validateDefinitions(canonicalizeDefinitions([def])).map((issue) => issue.code)).toEqual(raw)
    return raw
  }

  test('a comment that names an EPHEMERAL column is not a projection read', () => {
    for (const comment of ['-- raw', '# raw', '#! raw', '// raw', '/* a /* raw */ b */']) {
      const query = `SELECT id, count() ${comment}\nGROUP BY id`
      expect(codes(withEphemeral({ projections: [{ name: 'p', query }] }))).toEqual([])
    }
  })

  test('a projection read next to a comment is reported, quoted or not', () => {
    for (const projection of [
      { name: 'p', query: "SELECT id, count(raw) # raw's count\nGROUP BY id" },
      { name: 'p', query: 'SELECT id, count(`raw`) -- input\nGROUP BY id' },
      { name: 'p', query: 'SELECT id, count("raw") // input\nGROUP BY id' },
      { name: 'p', index: 'raw /* input */', type: 'basic' },
    ]) {
      expect(codes(withEphemeral({ projections: [projection] }))).toEqual(['column_ephemeral_in_projection'])
    }
    expect(codes(withEphemeral({ projections: [{ name: 'p', query: 'SELECT id AS raw -- alias\nORDER BY id' }] }))).toEqual([])
  })

  test('a commented partitionBy or skip index that names an EPHEMERAL column is reported', () => {
    expect(codes(withEphemeral({ partitionBy: '(ts, raw) -- by input' }))).toEqual(['column_kind_not_stored'])
    expect(
      codes(withEphemeral({ indexes: [{ name: 'idx_raw', type: 'minmax', expression: '"raw" # bare', granularity: 1 }] }))
    ).toEqual(['column_kind_not_stored'])
    expect(
      codes(withEphemeral({ indexes: [{ name: 'idx_raw', type: 'minmax', expression: 'length(raw) // derived', granularity: 1 }] }))
    ).toEqual([])
  })
})

// The migration file body codegen writes, without its header.
function renderMigrationBody(plan: MigrationPlan): string {
  return plan.operations
    .map((op) => `-- operation: ${op.type} key=${op.key} risk=${op.risk}\n${op.sql}`)
    .join('\n\n')
}

function sqlOf(plan: MigrationPlan, type: string): string | undefined {
  return plan.operations.find((op) => op.type === type)?.sql
}

function operationTypes(plan: MigrationPlan): string[] {
  return plan.operations.map((op) => op.type)
}
