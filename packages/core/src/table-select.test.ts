import { expect, test } from 'bun:test'
import { assertInitialLoadTargetAbsent, assertInitialLoadsSafe, dictionary, materializedView, planDiff, sql, table, toCreateSQL, view } from './index.js'

const base = { database: 'app', name: 'daily', engine: 'MergeTree', orderBy: ['id'] }
const columns = [{ name: 'id', type: 'UInt64' }]

test('table as accepts a single query and preserves quoted whitespace', () => {
  const def = table({ ...base, columns, as: "SELECT length('a  ; b') AS id; -- done" })
  expect(toCreateSQL(def)).toContain("AS\nSELECT length('a  ; b') AS id;")
  for (const as of ['', '-- comment', 'INSERT INTO t SELECT 1', 'SELECT 1; SELECT 2']) {
    expect(() => table({ ...base, columns, as })).toThrow('one SELECT')
  }
  const deferred = table({ ...base, columns: 'infer', as: sql`SELECT 1 AS id` })
  expect(() => toCreateSQL(deferred)).toThrow()
})

test('only the first create loads data, including when the table is later replaced', () => {
  const first = table({ ...base, columns, as: 'SELECT 1 AS id' })
  const edited = table({ ...base, columns, as: 'SELECT 2 AS id' })
  expect(planDiff([first], [edited]).operations).toEqual([])
  expect(planDiff([first], [table({ ...base, columns })]).operations).toEqual([])
  const replaced = planDiff([first], [{ ...edited, engine: 'ReplacingMergeTree' }])
  expect(replaced.operations.map((op) => op.type)).toEqual(['drop_table', 'create_table'])
  expect(replaced.operations[1]?.sql).not.toContain('SELECT')
})

test('a new load cannot run on every replica or read a dropped or recreated table', () => {
  const source = table({ ...base, columns })
  const copy = table({ ...base, name: 'copy', columns, as: 'SELECT id FROM app.daily' })
  expect(() => planDiff([], [copy], { cluster: 'cluster' })).toThrow()
  expect(() => planDiff([source], [copy])).toThrow()
  expect(() => planDiff([source], [copy, { ...source, engine: 'ReplacingMergeTree' }])).toThrow()
  const via = view({ database: 'app', name: 'via', as: 'SELECT id FROM app.daily' })
  expect(() => planDiff([source, via], [via, { ...copy, as: 'SELECT id FROM app.via' }])).toThrow()
  expect(planDiff([source, copy], [copy]).operations.map((op) => op.type)).toEqual(['drop_table'])
})

test('initial loads reject destructive source ALTERs and allow an updated view', () => {
  const source = table({ ...base, columns })
  const withValue = table({ ...base, columns: [...columns, { name: 'v', type: 'Float64' }] })
  const converted = table({ ...base, columns: [...columns, { name: 'v', type: 'Int64' }] })
  const copy = table({ ...base, name: 'copy', columns, as: 'SELECT v AS id FROM app.daily' })
  expect(() => planDiff([withValue], [source, copy])).toThrow()
  expect(() => planDiff([withValue], [converted, copy])).toThrow()
  expect(planDiff([source], [withValue, copy]).operations[0]?.type).toBe('alter_table_add_column')
  const via = view({ database: 'app', name: 'via', as: 'SELECT id FROM app.daily' })
  const edited = { ...via, as: 'SELECT id FROM app.daily WHERE id > 0' }
  const indirect = { ...copy, as: 'SELECT id FROM app.via' }
  expect(() => planDiff([source, via], [source, indirect])).toThrow()
  expect(() => planDiff([source, via], [edited, indirect])).toThrow()
  const plan = planDiff([source, via], [source, edited, indirect])
  expect(plan.operations.slice(-2).map((op) => op.type)).toEqual(['create_view', 'create_table'])
})

test('inference requires stable upstream columns and views, including CREATE without DROP', () => {
  const source = table({ ...base, columns })
  const extended = { ...source, columns: [...columns, { name: 'amount', type: 'UInt64' }] }
  const orders = view({ database: 'app', name: 'orders', as: 'SELECT id, amount FROM app.daily' })
  const reordered = { ...orders, as: 'SELECT amount, id FROM app.daily' }
  const archive = { ...extended, name: 'archive', inferredColumns: extended.columns, as: 'SELECT * FROM app.orders' }
  expect(() => planDiff([source, orders], [extended, orders, archive])).toThrow()
  const previous = [extended, orders]
  const next = [extended, reordered, archive]
  expect(() => planDiff(previous, next)).toThrow()
  const operations = planDiff(previous, next, { deferInitialLoadValidation: true }).operations
  const replace = operations.filter((op) => op.type !== 'drop_view')
  expect(() => assertInitialLoadsSafe(replace, previous, next)).toThrow()
  expect(toCreateSQL(archive)).toContain('SELECT `id`, `amount` FROM (\nSELECT * FROM app.orders\n)')
  expect(toCreateSQL({ ...archive, inferredColumns: undefined })).toEndWith('AS\nSELECT * FROM app.orders;')
})

test('an inferred load is rejected when the view it reads gets a new query in place', () => {
  const source = table({ ...base, columns })
  const sink = table({ ...base, name: 'sink', columns })
  const mv = (as: string) => materializedView({ database: 'app', name: 'mv', to: { database: 'app', name: 'sink' }, as })
  const copy = table({ ...base, name: 'copy', columns, as: 'SELECT * FROM app.mv' })
  const before = [source, sink, mv('SELECT id FROM app.daily')]
  const after = [source, sink, mv('SELECT id, 1 AS extra FROM app.daily')]
  expect(() => planDiff(before, [...after, { ...copy, inferredColumns: columns }])).toThrow()
  expect(planDiff(before, [...after, copy]).operations[0]?.type).toBe('alter_materialized_view_modify_query')
})

test('loads follow dictionary and Distributed sources and allow source comments', () => {
  const source = table({ ...base, columns: [...columns, { name: 'v', type: 'Float64' }] })
  const changed = { ...source, columns: [...columns, { name: 'v', type: 'Int64' }] }
  const commented = { ...source, columns: [...columns, { name: 'v', type: 'Float64', comment: 'value' }] }
  const lookup = dictionary({
    database: 'app', name: 'lookup', attributes: source.columns, primaryKey: ['id'],
    source: "CLICKHOUSE(DB 'app' TABLE 'daily')", layout: 'FLAT()', lifetime: '0',
  })
  const distributed = table({
    database: 'app', name: 'remote', columns: source.columns, engine: "Distributed('cluster', 'app', 'daily')",
  })
  const previous = [source, lookup, distributed]
  for (const as of ["SELECT dictGet('app.lookup', 'v', 1) AS id", 'SELECT v AS id FROM app.remote']) {
    const copy = table({ ...base, name: 'copy', columns, as })
    expect(() => planDiff(previous, [changed, lookup, distributed, copy])).toThrow()
    expect(planDiff(previous, [commented, lookup, distributed, copy]).operations.at(-1)?.type).toBe('create_table')
  }
})

test('loads reject source TTL changes, materialized target conversions and dictionary replacements', () => {
  const source = table({ ...base, columns: [...columns, { name: 'ts', type: 'DateTime' }] })
  const copy = table({ ...base, name: 'archive', columns, as: 'SELECT id FROM app.daily' })
  expect(() => planDiff([source], [{ ...source, ttl: 'ts + INTERVAL 30 DAY' }, copy])).toThrow()
  const mv = materializedView({ database: 'app', name: 'mv', as: 'SELECT * FROM app.events', to: { database: 'app', name: 'daily' } })
  const changed = { ...source, columns: [...columns, { name: 'ts', type: 'UInt32' }] }
  expect(() => planDiff([source, mv], [changed, mv, { ...copy, as: 'SELECT ts AS id FROM app.mv' }])).toThrow()
  const lookup = dictionary({
    database: 'app', name: 'lookup', attributes: source.columns, primaryKey: ['id'],
    source: "CLICKHOUSE(DB 'app' TABLE 'daily')", layout: 'FLAT()', lifetime: '0',
  })
  const inferred = { ...copy, inferredColumns: columns, as: "SELECT dictGet('app.lookup', 'ts', 1) AS id" }
  expect(() => planDiff([source, lookup], [source, { ...lookup, attributes: changed.columns }, inferred])).toThrow()
})

function expectLoadSettings(query: string, settings = '') {
  const as = settings ? `${query} ${settings}` : query
  const rendered = toCreateSQL({ ...table({ ...base, columns, as }), inferredColumns: columns })
  expect(rendered).toContain(`FROM (\n${query}\n)\nWHERE throwIf`)
  if (settings) expect(rendered).toEndWith(`= 0\n${settings};`)
}

test('only outer load settings move past the inferred type guard', () => {
  const as = "SELECT id FROM (SELECT 1 AS id SETTINGS max_threads = 1) SETTINGS /* outer */ max_partitions_per_insert_block = 500"
  const def = { ...table({ ...base, columns, as }), inferredColumns: columns }
  expect(toCreateSQL(def)).toContain('SELECT 1 AS id SETTINGS max_threads = 1)')
  expect(toCreateSQL(def)).toEndWith("= 0\nSETTINGS /* outer */ max_partitions_per_insert_block = 500;")
})

test('settings before a set operation stay inside the guarded SELECT', () => {
  for (const operator of ['UNION ALL', 'EXCEPT', 'INTERSECT']) {
    const as = `SELECT 1 AS id SETTINGS max_threads = 1 ${operator} SELECT 2 AS id`
    expectLoadSettings(as)
    expectLoadSettings(as, 'SETTINGS use_query_cache, max_partitions_per_insert_block = 500')
  }
})

test('insert settings follow implicit table and projection aliases', () => {
  const limit = 'max_partitions_per_insert_block = 500'
  expectLoadSettings('WITH 1 AS settings FROM t select SELECT *', `SETTINGS ${limit}`)
  const aliases = ['when', 'then', 'by', 'select', 'qualify']
  const projections = [
    'SELECT 7', 'SELECT 1 AS id, 7', 'SELECT 1+7', 'SELECT -7', 'SELECT DISTINCT 7', 'SELECT ALL 7',
    'SELECT 1 AS id, toUInt64(7)', 'WITH 1 AS n SELECT n+1', 'SELECT CASE WHEN 1 THEN 1 ELSE 0 END',
    'SELECT (1+2)', 'SELECT CAST(1 AS UInt64)', 'WITH 1 AS n SELECT n', 'SELECT if(1,2,3)', 'SELECT [1,2][1]',
  ]
  const sources = [...aliases, 'and', 'or', 'regexp', 'div', 'mod', 'in', 'AS qualify', 'AS then', 'AS when', 'AS else', '`then`', '`when`', '`else`']
  for (const query of [
    ...projections.flatMap((query) => aliases.map((alias) => `${query} ${alias}`)),
    ...sources.map((alias) => `SELECT id FROM app.transfers ${alias}`),
    ...sources.map((alias) => `SELECT id FROM (SELECT id FROM app.transfers) ${alias}`),
    ...sources.map((alias) => `SELECT x.number AS id FROM numbers(128) x, numbers(1) ${alias}`),
    'SELECT 1 AS distinct FROM numbers(1) and',
    'SELECT id, 7 then FROM t and',
    'SELECT id, FROM t and',
    'WITH 7 AS `select` FROM numbers(9) AS union SELECT select AS or',
    'SELECT id FROM t ORDER BY NOT in',
    'SELECT id FROM t then WHERE NOT from',
    'WITH 1 AS settings SELECT row_number() OVER () AS id FROM t QUALIFY settings',
    'SELECT a.v FROM a JOIN b ON a.v = b.v, c then',
    'SELECT 1 * except FROM t then',
    'SELECT * EXCEPT (v) FROM app.transfers then',
    'SELECT * EXCEPT (v), 7 then',
    'WITH 1 AS n FROM app.transfers SELECT * EXCEPT from',
    "WITH 1 AS n FROM t SELECT COLUMNS('x') EXCEPT from WHERE select",
    'WITH 1 AS n FROM t then WHERE select',
    'WITH 1 AS seed FROM t SELECT TOP 128 * EXCEPT from EXCEPT select',
    'WITH 1 AS settings FROM t SELECT select col',
    'WITH 1 AS settings FROM t select SELECT * EXCEPT from',
    'SELECT * EXCEPT from FROM app.transfers then',
    'SELECT 7 AS v, 1 AS n UNION ALL FROM t CROSS JOIN (SELECT 1 AS n) then',
    ...['union', 'except', 'intersect'].map((alias) => `SELECT v AS ${alias} FROM app.transfers then`),
    'WITH 1 AS `order` SELECT order by',
    'WITH 1 AS `group` SELECT group by',
  ]) {
    for (const settings of [`SETTINGS ${limit}`, `SETTINGS use_query_cache, ${limit}`, 'SETTINGS use_query_cache']) {
      expectLoadSettings(query, settings)
    }
  }
})

test('settings can be a column with an implicit alias', () => {
  for (const projection of ['settings id, title', 's.settings id, title', 'title, settings id, v', 'DISTINCT settings id, v', 'ALL settings id, n = 1 AS x', 'a + settings id, n = 1 AS x', 'a * settings id, n = 1 AS x']) {
    expectLoadSettings(`SELECT ${projection} FROM app.source AS s`)
  }
})

test('word operators consume settings as an operand before an implicit alias', () => {
  for (const query of [
    'WITH 1 AS settings SELECT NOT settings id',
    'WITH 1 AS settings SELECT NOT /* keep */ NOT settings id',
    'WITH 1 AS settings SELECT 1 AND settings id, n = 1 AS same FROM (SELECT 1 AS n)',
    'WITH 1 AS settings SELECT 1 AS id WHERE id AND settings = 1',
    'WITH 1 AS settings SELECT 1 IS DISTINCT FROM 2 AND settings id',
    'WITH 1 AS settings SELECT 1 AS id ORDER BY 1 IS NOT DISTINCT FROM 2 OR settings DESC, id = 1',
    'WITH 1 AS settings SELECT 1 AS id ORDER BY CASE WHEN 1 IS DISTINCT FROM 2 THEN settings END',
    'WITH 1 AS settings, 1 AS `from` SELECT CASE WHEN from THEN settings END AS id',
    'WITH 1 AS settings SELECT CASE WHEN settings THEN settings END = 1',
    'WITH 1 AS settings SELECT 1 AS id ORDER BY settings DESC, id = 1',
    'SELECT id FROM t then ORDER BY settings DESC',
    'SELECT 7 then ORDER BY settings DESC',
    'SELECT id FROM t when ORDER /* key */ BY settings DESC',
    'SELECT id FROM t AS then ORDER BY settings DESC',
    'SELECT id FROM t then GROUP BY settings, id',
    'SELECT 7 then LIMIT 1 BY settings',
    'SELECT id FROM t ORDER BY a WITH FILL FROM 1 TO 3, b AND settings DESC',
    'WITH 1 AS n FROM t SELECT settings id',
    'WITH 1 AS settings FROM u SELECT TOP 1 * EXCEPT from, 1 AND settings id',
    "WITH 1 AS settings FROM u SELECT COLUMNS('x') EXCEPT from, 1 AND settings id",
    'WITH 1 AS settings FROM a JOIN b ON a.v = b.v, c then SELECT settings id',
    'WITH 1 AS settings FROM a JOIN b ON a.v = b.v, c then SELECT 1 AND settings id',
    'WITH 1 AS settings FROM u JOIN u AS b USING (v) SELECT settings id',
    'WITH 1 AS settings FROM u then SELECT NOT settings id',
    'WITH 1 AS settings FROM u JOIN u AS b ON u.v = b.v JOIN u AS c USING (v) SELECT settings id',
    'WITH 1 AS settings FROM u JOIN u AS b ON u.v = b.v AND settings = 1 SELECT settings id',
    'SELECT 1 AS id UNION ALL FROM a JOIN b USING (v) SELECT settings id',
    ...['union', 'except', 'intersect'].map((column) => `WITH 1 AS settings FROM u JOIN u AS b USING (v) SELECT ${column} OR settings id`),
    'WITH 1 AS settings SELECT 7 then UNION ALL SELECT settings id',
    'WITH 1 AS settings FROM t select SELECT NOT settings id',
    'WITH 1 AS settings FROM t AS select SELECT NOT settings id',
    'WITH 1 AS settings FROM t select SELECT NOT NOT settings id',
    'SELECT id, 7 when FROM t and ORDER BY settings DESC',
    'SELECT id, FROM t and ORDER BY settings DESC',
    'SELECT id, from AND settings x FROM t',
    'SELECT id, 7 then FROM settings s',
    'WITH 1 AS settings FROM t SELECT join AND settings id UNION ALL SELECT 1 id',
    ...['select', 'AS select', '`select`'].map((alias) =>
      `WITH 1 AS settings FROM t ${alias} JOIN t AS j USING(id) SELECT settings use_query_cache`),
    'WITH 1 AS settings FROM t SELECT select * settings id',
    'WITH 1 AS settings FROM t SELECT select AND settings id',
    'WITH 1 AS settings SELECT TOP (1) * UNION ALL SELECT settings use_query_cache',
    'WITH 1 AS settings SELECT TOP (1) * EXCEPT from REPLACE (x+1 AS x), 1 AND settings id',
    'WITH 7 AS settings FROM t SELECT TOP 1 * UNION SELECT settings use_query_cache',
    'WITH 7 AS settings FROM t SELECT TOP 1 * INTERSECT SELECT settings id',
    'WITH 1 AS settings SELECT 1 id EXCEPT (SELECT 2 id) EXCEPT SELECT settings id',
    'SELECT 7 then EXCEPT FROM t SELECT settings id',
    'SELECT 7 then INTERSECT FROM t SELECT settings id',
    ...['UNION', 'EXCEPT', 'INTERSECT'].map((op) => `SELECT id FROM a ${op} FROM b SELECT settings id`),
    'WITH 1 AS settings SELECT 1 AS id LIMIT 1 BY settings, id = 1',
    'WITH 1 AS settings SELECT 0 OR settings id',
    'WITH (1,2) AS settings SELECT 2 GLOBAL IN settings id',
    'WITH 1 AS settings SELECT 1 NOT IN settings id',
    'WITH 1 AS settings SELECT 1 BETWEEN 0 AND settings id',
    'WITH 3 AS settings SELECT 10 DIV settings id',
    'WITH 3 AS settings SELECT 10 MOD settings id',
    "WITH 'a' AS settings SELECT 'a' LIKE settings id",
    "WITH 'a' AS settings SELECT 'a' NOT ILIKE settings id",
    "WITH 'a' AS settings SELECT 'a' REGEXP settings id",
    'WITH 1 AS settings SELECT 1 AS id ORDER BY NOT settings DESC, id = 1',
    'WITH 1 AS settings SELECT 1 AS id ORDER BY id, NOT settings DESC, id = 1',
    'WITH 1 AS settings SELECT 1 AS id GROUP BY id, NOT settings',
    'WITH 1 AS settings SELECT 1 AS n, NOT settings id',
    'WITH 1 AS settings SELECT 1 AS id WHERE CASE WHEN 0 THEN 1 ELSE settings END',
    'WITH 1 AS settings SELECT 1 AS id WHERE CASE WHEN 0 THEN 1 ELSE settings END = 1',
    'WITH 1 AS settings SELECT 1 AS id WHERE CASE WHEN 1 THEN settings END',
    'WITH 1 AS settings SELECT 1 AS id WHERE CASE WHEN settings THEN settings /* keep */ END = 1',
    'WITH 1 AS settings SELECT 1 AS id ORDER BY CASE WHEN settings THEN settings END, id = 1',
    'WITH `on` AS (SELECT number AS id FROM numbers(128)) SELECT * FROM on',
    'SELECT id, value, FROM settings FINAL',
    'SELECT id, value, /* keep */ FROM settings s',
    'SELECT id FROM settings GROUP BY id UNION ALL SELECT id, FROM settings s',
    'SELECT 1 AS id UNION ALL WITH 1 AS settings SELECT NOT settings id',
    'SELECT 1 AS not',
    'WITH 1 AS div SELECT div',
    'SELECT s.mod FROM (SELECT 1 AS mod) AS s',
  ]) {
    expectLoadSettings(query)
    expectLoadSettings(query, 'SETTINGS /* keep */ use_query_cache, max_partitions_per_insert_block = 500')
  }
})

test('operator and clause words can name a table or sort key before SETTINGS', () => {
  const settings = 'SETTINGS max_partitions_per_insert_block=188'
  for (const name of ['div', 'like', 'and', 'or', 'by', 'as', 'where', 'select', 'from', 'on']) {
    for (const query of [
      `SELECT number AS id FROM numbers(128) AS ${name}`,
      `SELECT number AS id, number AS ${name} FROM numbers(128) ORDER BY ${name}`,
      `SELECT number AS id, number AS ${name} FROM numbers(128) ORDER BY id, ${name}`,
      `SELECT number AS id, number AS ${name} FROM numbers(128) GROUP BY id, ${name}`,
    ]) {
      expectLoadSettings(query, settings)
    }
  }
})

test('keyword operands end an expression before insert settings', () => {
  const settings = 'SETTINGS max_partitions_per_insert_block = 500'
  for (const word of ['from', 'on', 'by', 'as', 'where', 'select', 'with', 'distinct', 'join', 'prewhere', 'having', 'qualify', 'settings']) {
    for (const prefix of ['WHERE', 'WHERE 1 =', 'WHERE number < 128 AND', 'ORDER BY 2 *']) {
      const query = `SELECT number AS id FROM (SELECT number, 1 AS \`${word}\` FROM numbers(128)) ${prefix} ${word}`
      expectLoadSettings(query, settings)
    }
  }
})

test('key clauses can end the query before insert settings', () => {
  for (const clause of ['GROUP BY ALL', 'ORDER BY ALL', 'ORDER BY ALL DESC', 'GROUP BY *', 'ORDER BY *', 'LIMIT 1 BY *', 'ORDER BY id WITH FILL, from', 'ORDER BY id WITH FILL FROM 1 TO 3, from']) {
    const query = `SELECT id FROM app.source ${clause}`
    for (const settings of ['SETTINGS use_query_cache', 'SETTINGS use_query_cache, enable_reads_from_query_cache', 'SETTINGS max_partitions_per_insert_block = 500']) {
      expectLoadSettings(query, settings)
    }
  }
})

test('indirect loads protect matching sources until a separate migration', () => {
  const fields = [...columns, { name: 'v', type: 'Float64' }]
  const source = table({ ...base, name: 'events_2023', columns: fields })
  const changed = { ...source, columns: [...columns, { name: 'v', type: 'Int64' }] }
  const unrelated = [{ ...source, name: 'orders' }, { ...source, database: 'elsewhere' }]
  const archive = table({ ...base, name: 'archive', columns: fields })
  for (const target of [
    "merge('app', '^events_')", "merge(app, '^events_[0-9]+$')",
    "cluster('c', 'app', 'events_2023')", 'clusterAllReplicas(c, app, events_2023)',
    "remote('host', 'app', 'events_2023', 'user')", "remoteSecure('host', 'app.events_2023')",
    "cluster('c', app.events_2023)",
    "Merge('app', '^events_')", "Buffer('app', 'events_2023', 1, 10, 100, 1, 100, 1, 100)",
    'Buffer(app, events_2023, 1, 10, 100, 1, 100, 1, 100)',
  ]) {
    const via = /^(Merge|Buffer)/.test(target)
      ? [table({ database: 'app', name: 'via', engine: target, columns: fields })] : []
    const copy = { ...archive, as: `SELECT * FROM ${via.length ? 'app.via' : target}` }
    const previous = [source, ...via]
    const loaded = [...previous, copy]
    expect(() => planDiff(previous, [...via, copy]), target).toThrow()
    expect(() => planDiff(previous, [changed, ...via, copy]), target).toThrow()
    expect(planDiff([...previous, ...unrelated], loaded).operations.at(-1)?.type).toBe('create_table')
    expect(planDiff(previous, loaded).operations.at(-1)?.type).toBe('create_table')
    expect(planDiff(loaded, [...via, copy]).operations[0]?.type).toBe('drop_table')
    expect(planDiff(loaded, [changed, ...via, copy]).operations[0]?.type).toBe('alter_table_modify_column')
  }
  for (const pattern of ["'(?i)^EVENTS_'", "'^other|events'", "concat('events', '_')", "'^events_2024?'"]) {
    const copy = { ...archive, as: `SELECT * FROM merge('app', ${pattern})` }
    expect(() => planDiff([source], [copy])).toThrow()
  }
})

test('implicit and dynamic database selectors include possible matches behind views', () => {
  const source = table({ ...base, name: 'events_2023', columns })
  for (const target of [
    "merge('^events_')", "merge(currentDatabase(), '^events_')",
    "merge(REGEXP('^app$'), '^events_')", "merge('app', '^events_[0-9]{4}$')",
    "cluster('c', 'app.events_2023')",
  ]) {
    const via = view({ database: 'app', name: 'via', as: `SELECT * FROM ${target}` })
    const copy = table({ ...base, columns, as: 'SELECT * FROM app.via' })
    expect(() => planDiff([source, via], [via, copy]), target).toThrow()
    expect(() => planDiff([source, via], [source, via, copy]), target).not.toThrow()
  }
})

test('unqualified loads use the connection database even with a different destination', () => {
  const source = table({ ...base, columns })
  const other = { ...source, database: 'other' }
  const archive = { ...other, name: 'archive' }
  for (const as of [
    'SELECT * FROM daily', 'SELECT * FROM (SELECT * FROM daily)',
    'SELECT id FROM numbers(1), daily', 'SELECT id FROM numbers(1) JOIN daily ON number = id',
    "SELECT * FROM merge('^daily$')", "SELECT * FROM merge(currentDatabase(), '^daily$')",
  ]) {
    expect(() => planDiff([source, other], [other, { ...archive, as }]), as).toThrow()
  }
  for (const as of [
    'SELECT * FROM other.daily', 'WITH daily AS (SELECT 1 AS id) SELECT id FROM daily',
    "SELECT * FROM merge('other', '^daily$')",
  ]) {
    expect(() => planDiff([source, other], [other, { ...archive, as }]), as).not.toThrow()
  }
})

test('initial loads follow unqualified reads through views across databases', () => {
  const source = table({ ...base, columns: [...columns, { name: 'v', type: 'Float64' }] })
  const changed = { ...source, columns: [...columns, { name: 'v', type: 'Int64' }] }
  const other = { ...source, database: 'other' }
  const archive = { ...other, name: 'archive', as: 'SELECT * FROM other.via' }
  for (const as of [
    'SELECT * FROM daily', 'SELECT * FROM (SELECT * FROM daily)',
    'SELECT id,v FROM numbers(1), daily', 'WITH x AS (SELECT * FROM daily) SELECT * FROM x',
  ]) {
    const fields = { database: 'other', name: 'via', as }
    for (const via of [view(fields), materializedView({ ...fields, to: { database: 'other', name: 'sink' } })]) {
      const previous = [source, other, via]
      expect(() => planDiff(previous, [other, via, archive]), as).toThrow()
      expect(() => planDiff(previous, [changed, other, via, archive]), as).toThrow()
      expect(() => planDiff(previous, [changed, other, via]), as).not.toThrow()
      expect(() => planDiff(previous, [...previous, archive]), as).not.toThrow()
    }
  }
  for (const as of ['SELECT * FROM other.daily', 'WITH daily AS (SELECT 7 AS id, 1.75 AS v) SELECT * FROM daily']) {
    const via = view({ database: 'other', name: 'via', as })
    expect(() => planDiff([source, other, via], [other, via, archive]), as).not.toThrow()
  }
})

test('possible matches do not reverse dependencies in view or load chains', () => {
  const existing = table({ ...base, name: 'events_2023', columns })
  const loaded = table({ ...base, name: 'archive', columns, as: 'SELECT 1 AS id' })
  const previous = [existing, loaded]
  const query = "SELECT id FROM merge('app', '^events_[0-9]{4}$')"
  for (const as of [query, "SELECT * FROM clusterAllReplicas('default', merge('system', '^query_log'))"]) {
    const yearly = view({ database: 'app', name: 'yearly_events', as })
    const daily = view({ database: 'app', name: 'events_daily', as: 'SELECT * FROM app.yearly_events' })
    const next = [...previous, daily, yearly]
    const names = (a: typeof next, b: typeof next) =>
      planDiff(a, b).operations.filter((op) => op.key.startsWith('view:')).map((op) => op.key)
    expect(names(previous, next)).toEqual(['view:app.yearly_events', 'view:app.events_daily'])
    expect(names(next, previous)).toEqual(['view:app.events_daily', 'view:app.yearly_events'])
  }
  const local = view({ database: 'app', name: 'yearly_events', as: 'SELECT id FROM events_2023' })
  const foreign = view({ database: 'aa', name: 'events_2023', as: 'SELECT id FROM app.yearly_events' })
  expect(planDiff(previous, [...previous, local, foreign]).operations.slice(-2).map((op) => op.key))
    .toEqual(['view:app.yearly_events', 'view:aa.events_2023'])
  const added = { ...loaded, name: 'events_2024' }
  const yearly = { ...loaded, name: 'a_yearly', as: query }
  const total = { ...loaded, name: 'events_total', as: 'SELECT id FROM app.a_yearly' }
  const chain = planDiff(previous, [...previous, { ...yearly, name: 'yearly' }, { ...total, as: 'SELECT id FROM app.yearly' }])
  expect(chain.operations.slice(-2).map((op) => op.key)).toEqual(['table:app.yearly', 'table:app.events_total'])
  const ordered = planDiff(previous, [...previous, total, yearly, added])
  expect(ordered.operations.filter((op) => op.type === 'create_table').map((op) => op.key))
    .toEqual(['table:app.events_2024', 'table:app.a_yearly', 'table:app.events_total'])
  const uncertain = { ...yearly, as: "SELECT * FROM merge('app', '^events_(2023|2024)$')" }
  expect(planDiff(previous, [...previous, uncertain, added]).operations.slice(-2).map((op) => op.key))
    .toEqual(['table:app.events_2024', 'table:app.a_yearly'])
  const cyclic = { ...uncertain, name: 'events_a', as: "SELECT * FROM merge('app', '^events_.*')" }
  expect(() => planDiff(previous, [...previous, cyclic, { ...cyclic, name: 'events_b' }])).toThrow()
  expect(() => planDiff(previous, [...previous, uncertain])).not.toThrow()
})

test('membership checks protect unqualified table sets without adding speculative order edges', () => {
  const source = table({ ...base, name: 'cohort', columns: [{ name: 'val', type: 'Float64' }], orderBy: ['tuple()'] })
  const changed = { ...source, columns: [{ name: 'val', type: 'Int64' }] }
  const archive = table({ ...base, database: 'other', columns })
  for (const predicate of [
    '1.75 IN cohort', '1.75 GLOBAL IN `cohort`', '1.25 NOT IN "cohort"', '1.25 GLOBAL NOT IN cohort',
    'nullIn(1.75, cohort)', 'notNullIn(1.25, cohort)', 'globalNullIn(1.75, cohort)', 'globalNotNullIn(1.25, cohort)',
    '1.75 IN app.cohort', '1.75 IN ((cohort))', 'in(toFloat64(1.75), cohort)', 'globalNotIn(1.25, (cohort))',
  ]) {
    const as = `SELECT toUInt64(7) AS id WHERE (${predicate})`
    const via = view({ database: 'other', name: 'via', as })
    for (const query of [as, 'SELECT id FROM other.via']) {
      const copy = { ...archive, as: query }
      expect(() => planDiff([source, via], [changed, via, copy]), predicate).toThrow()
      expect(() => planDiff([source, via], [via, copy]), predicate).toThrow()
      expect(() => planDiff([source, via], [source, via, copy]), predicate).not.toThrow()
    }
  }
  for (const as of [
    'WITH cohort AS (SELECT 1.75) SELECT 7 AS id WHERE 1.75 IN cohort',
    'SELECT 7 AS id WHERE 1.75 IN other.cohort', 'SELECT 7 AS id WHERE 1.75 IN (1.75, 2)',
  ]) {
    expect(() => planDiff([source], [changed, { ...archive, as }]), as).not.toThrow()
  }
  const loaded = { ...archive, as: 'SELECT 1 AS id' }
  const via = view({ database: 'other', name: 'via', as: 'SELECT 7 AS id WHERE 1.75 IN cohort' })
  const dependent = view({ database: 'app', name: 'cohort', as: 'SELECT id FROM other.via' })
  expect(planDiff([loaded], [loaded, dependent, via]).operations.slice(-2).map((op) => op.key))
    .toEqual(['view:other.via', 'view:app.cohort'])
})

test('possible sources yield to downstream views and exclude the load itself', () => {
  const source = table({ ...base, name: 'events_2023', columns })
  const archive = { ...source, name: 'all_events', as: "SELECT id FROM merge('app', '^events_\\\\d{4}$')" }
  const daily = view({ database: 'app', name: 'events_daily', as: 'SELECT id FROM app.all_events' })
  const sink = { ...source, name: 'events_agg' }
  const mv = materializedView({
    database: 'app', name: 'events_capture', as: daily.as, to: { database: 'app', name: sink.name },
  })
  const created = planDiff([source], [source, archive, daily, sink, mv]).operations.map((op) => op.key)
  expect(created.indexOf('table:app.events_agg')).toBeLessThan(created.indexOf('materialized_view:app.events_capture'))
  expect(created.indexOf('table:app.all_events')).toBeLessThan(created.indexOf('view:app.events_daily'))
  expect(created.indexOf('table:app.all_events')).toBeLessThan(created.indexOf('materialized_view:app.events_capture'))
  const via = view({ database: 'app', name: 'v_all', as: "SELECT id FROM merge('app', '^events_')" })
  const inferred = { ...source, name: 'events_all', as: 'SELECT id FROM app.v_all', inferredColumns: columns }
  expect(() => planDiff([source, via], [source, via, inferred])).not.toThrow()
  expect(() => planDiff([source, via], [via, inferred])).toThrow()
})

test('possible readers never jump ahead of a load and grouped years leave unrelated tables alone', () => {
  const source = table({ ...base, name: 'events_2023', columns })
  const archive = { ...source, name: 'active_users', as: "SELECT id FROM merge('app', '^events_\\\\d{4}$')" }
  const grouped = "SELECT id FROM merge('app', '^events_(2023|2024)$')"
  for (const as of [
    'SELECT id FROM app.events_2023 WHERE id IN active_users',
    "SELECT id FROM merge('app', '^active_(users|x)$')", grouped,
  ]) {
    const via = view({ database: 'app', name: 'events_active', as })
    expect(planDiff([source], [source, archive, via]).operations.slice(-2).map((op) => op.key))
      .toEqual(['table:app.active_users', 'view:app.events_active'])
  }
  const broad = { ...archive, as: "SELECT * FROM merge('app', '^events_.*')" }
  for (const as of ['SELECT id FROM app.events_2023 WHERE id IN active_users', "SELECT id FROM merge('app', '^active_.*')"]) {
    const via = view({ database: 'app', name: 'events_active', as })
    expect(() => planDiff([source], [source, broad, via])).toThrow()
    const independent = view({ database: 'app', name: 'events_other', as: grouped })
    expect(() => planDiff([source], [source, broad, via, independent])).toThrow()
  }
  const users = { ...source, name: 'users' }
  const copy = { ...archive, as: grouped }
  expect(() => planDiff([source, users], [source, copy])).not.toThrow()
  expect(() => planDiff([source], [source, users, { ...copy, inferredColumns: columns }])).not.toThrow()
  expect(() => planDiff([source], [copy])).toThrow()
})

test('quoted engines and functions keep their load dependencies while strings stay literals', () => {
  const source = table({ ...base, name: 'events_2023', columns })
  const archive = { ...source, name: 'archive' }
  for (const quote of ['"', '`']) {
    const id = (name: string) => quote + name + quote
    for (const engine of [
      `${id('Merge')}('app', '^events_')`,
      `${id('Buffer')}(app, events_2023, 1, 10, 100, 1, 100, 1, 100)`,
      `${id('Distributed')}('cluster', 'app', 'events_2023')`,
    ]) {
      const via = table({ database: 'app', name: 'via', engine, columns })
      const copy = { ...archive, as: 'SELECT id FROM app.via' }
      expect(() => planDiff([source, via], [via, copy]), engine).toThrow()
      expect(() => planDiff([source, via], [source, via, copy]), engine).not.toThrow()
    }
    for (const as of [
      `SELECT id FROM ${id('merge')}('app', '^events_[0-9]{4}$')`,
      `SELECT id FROM ${id('cluster')}('c', 'app', 'events_2023')`,
      `SELECT id FROM ${id('remote')}('host', 'app', 'events_2023')`,
      `SELECT 7 AS id WHERE ${id('in')}(7, ${id('events_2023')})`,
      `SELECT ${id('joinGet')}('app.events_2023', 'id', 7) AS id`,
    ]) {
      expect(() => planDiff([source], [{ ...archive, as }]), as).toThrow()
      expect(() => planDiff([source], [source, { ...archive, as }]), as).not.toThrow()
    }
  }
  const as = "SELECT length('merge(''app'', ''^events_'')') AS id"
  expect(() => planDiff([source], [{ ...archive, as }])).not.toThrow()
})

test('named prerequisites take precedence over possible reverse reads across Merge patterns', () => {
  for (const [name, pattern] of [
    ['events_2023', '^events_2023$'], ['events_2023', '^events_[0-9]{4}$'],
    ['events_2023', '^events_(2023|2024)$'], ['events_2023_01', '^events_\\\\d{4}_\\\\d{2}$'],
    ['events_2023', '^events_'],
  ] as const) {
    const source = table({ ...base, name, columns })
    const as = `SELECT id FROM merge('app', '${pattern}')`
    const first = { ...source, name: 'all_events', as }
    const via = view({ database: 'app', name: 'v_all', as })
    for (const prefix of ['app.', '']) {
      const total = { ...source, name: 'events_total', as: `SELECT id FROM ${prefix}all_events` }
      const reader = view({ database: 'app', name: 'events_reader', as: total.as })
      const overView = { ...total, as: `SELECT id FROM ${prefix}v_all` }
      const cases = [
        { objects: [total, first], expected: ['table:app.all_events', 'table:app.events_total'] },
        { objects: [overView, via], expected: ['view:app.v_all', 'table:app.events_total'] },
        { objects: [reader, first], expected: ['table:app.all_events', 'view:app.events_reader'] },
      ]
      for (const { objects, expected } of cases) {
        const plan = planDiff([source], [source, ...objects])
        expect(plan.operations.slice(-2).map((op) => op.key), pattern).toEqual(expected)
        expect(() => planDiff([source], objects), pattern).toThrow()
      }
      const cycle = { ...first, as: `SELECT id FROM ${prefix}events_total` }
      expect(() => planDiff([source], [source, cycle, total]), pattern).toThrow()
    }
  }
  const local = table({ ...base, name: 'events', columns })
  const via = view({ database: 'app', name: 'recent', as: 'SELECT id FROM events' })
  const archive = { ...local, database: 'archive', as: 'SELECT id FROM app.recent' }
  expect(planDiff([local], [local, via, archive]).operations.slice(-2).map((op) => op.key))
    .toEqual(['view:app.recent', 'table:archive.events'])
})

test('a new or recreated Merge view waits for the first matching load with or without a final archive', () => {
  const seed = view({ database: 'app', name: 'z_seed', as: 'SELECT toUInt64(77) AS id' })
  const source = table({ ...base, name: 'events_2024_01', columns, as: 'SELECT id FROM app.z_seed' })
  const copy = { ...source, name: 'events_total', as: 'SELECT id FROM app.a_list' }
  for (const pattern of ['^events_', '^events_20', '^events_(2023_12|2024_01)$', '^events_\\\\d{4}_\\\\d{2}$']) {
    const via = view({ database: 'app', name: 'a_list', as: `SELECT id FROM merge('app', '${pattern}')` })
    const expected = ['view:app.z_seed', 'table:app.events_2024_01', 'view:app.a_list']
    const original = { ...via, as: 'SELECT toUInt64(11) AS id' }
    for (const previous of [[], [original]]) {
      expect(planDiff(previous, [seed, source, via]).operations.slice(-3).map((op) => op.key), pattern).toEqual(expected)
      expect(planDiff(previous, [seed, source, via, copy]).operations.slice(-4).map((op) => op.key), pattern)
        .toEqual([...expected, 'table:app.events_total'])
    }
    const sink = table({ ...base, name: 'sink', columns })
    const mv = materializedView({ database: 'app', name: 'a_mv', as: via.as, refresh: { every: '1 HOUR' }, to: { database: 'app', name: sink.name } })
    const plan = planDiff([sink, { ...mv, as: original.as }], [sink, seed, source, mv])
    expect(plan.operations.slice(-3).map((op) => op.key), pattern)
      .toEqual(['view:app.z_seed', 'table:app.events_2024_01', 'materialized_view:app.a_mv'])
  }
})

test('spreading an inferred table keeps inference only when its columns stay pending', () => {
  const daily = table({ ...base, columns: 'infer', as: 'SELECT number AS id FROM numbers(3)' })
  const explicit = table({ ...daily, name: 'explicit', columns })
  expect(explicit.inferredColumns).toBeUndefined()
  expect(toCreateSQL(explicit)).toEndWith('AS\nSELECT number AS id FROM numbers(3);')
  expect(table({ ...daily, name: 'inferred' }).inferredColumns).toEqual([])
})

test('marked CREATE OR REPLACE loads require absence even with quoted names', async () => {
  const sql = 'CREATE /* edit */ OR REPLACE TABLE `my db`."copy" (id UInt32) ENGINE = Memory AS SELECT 1 AS id'
  const reads: string[] = []
  await assertInitialLoadTargetAbsent(sql, async (query) => {
    reads.push(query)
    return [{ result: 0 }]
  })
  expect(reads).toEqual(['EXISTS TABLE `my db`.copy'])
  await expect(assertInitialLoadTargetAbsent(sql, async () => [{ result: 1 }])).rejects.toThrow('preserve the table')
})

test('only a top-level load checks the destination of a marked create', async () => {
  const create = 'CREATE TABLE IF NOT EXISTS app.copy (id UInt64) ENGINE = Memory'
  const existing = async () => [{ result: 1 }]
  for (const query of ['(SELECT 1)', '((SELECT 1) UNION ALL (SELECT 2))', 'FROM numbers(1) SELECT number', '(WITH 1 AS n SELECT n)']) {
    await expect(assertInitialLoadTargetAbsent(`${create} AS /* edit */ ${query}`, existing)).rejects.toThrow('preserve the table')
  }
  for (const definition of [
    'id UInt64 ALIAS (SELECT 1)',
    'id UInt64, PROJECTION p (WITH 1 AS n SELECT id + n)',
    "id UInt64 COMMENT 'AS FROM t SELECT id'",
  ]) {
    await assertInitialLoadTargetAbsent(create.replace('id UInt64', definition), existing)
  }
})
