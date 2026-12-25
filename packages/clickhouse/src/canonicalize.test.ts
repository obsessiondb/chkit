import { describe, expect, test } from 'bun:test'

import {
  buildFunctionRegistry,
  canonicalizeSqlFragments,
  createSqlFormatter,
  normalizeFunctionNames,
  type FunctionRegistryRow,
} from './canonicalize.js'
import type { ClickHouseExecutor } from './index.js'

// A small system.functions stand-in: the case-insensitive entries the drift
// tests exercise, plus camelCase natives that must keep their written case.
const TEST_REGISTRY_ROWS: FunctionRegistryRow[] = [
  { name: 'floor', case_insensitive: 1, alias_to: '' },
  { name: 'ceil', case_insensitive: 1, alias_to: '' },
  { name: 'ceiling', case_insensitive: 1, alias_to: 'ceil' },
  { name: 'lower', case_insensitive: 1, alias_to: '' },
  { name: 'lcase', case_insensitive: 1, alias_to: 'lower' },
  { name: 'count', case_insensitive: 1, alias_to: '' },
  { name: 'substring', case_insensitive: 1, alias_to: '' },
  { name: 'cityHash64', case_insensitive: 0, alias_to: '' },
  { name: 'toUnixTimestamp', case_insensitive: 0, alias_to: '' },
  { name: 'concat', case_insensitive: 0, alias_to: '' },
]

const TEST_REGISTRY = buildFunctionRegistry(TEST_REGISTRY_ROWS)

function formatted(values: Array<string | null>) {
  return values.map((value) => [value === null ? null : 1, value])
}

// Minimal executor stand-in: records the SQL it was asked to run, answers the
// system.functions read from `registryRows` (or throws for it when they are
// null), and replays a canned arrayMap result for the formatting query.
function fakeExecutor(
  reply: Array<string | null>,
  capture: { sql?: string },
  registryRows: FunctionRegistryRow[] | null = TEST_REGISTRY_ROWS
): ClickHouseExecutor {
  return {
    async query<T>(sql: string): Promise<T[]> {
      capture.sql = sql
      if (sql.includes('system.functions')) {
        if (registryRows === null) throw new Error('system.functions unreadable')
        return registryRows as unknown as T[]
      }
      return [{ formatted: formatted(reply) } as unknown as T]
    },
  } as unknown as ClickHouseExecutor
}

describe('canonicalizeSqlFragments', () => {
  test('reads the function registry once per formatter, lazily, including when access is denied', async () => {
    let reads = 0
    const warnings: unknown[] = []
    const executor = {
      async query(sql: string) {
        if (sql.includes('system.functions')) {
          if (++reads === 1) throw new Error('denied')
          return TEST_REGISTRY_ROWS
        }
        return [{ formatted: formatted([sql.includes('SELECT 0, ') ? 'SELECT 0, FLOOR(x)' : 'SELECT FLOOR(x)']) }]
      },
    } as unknown as ClickHouseExecutor
    for (const name of ['FLOOR', 'floor']) {
      const format = createSqlFormatter(executor, error => warnings.push(error))
      const before = reads
      await format(['  '], { wrap: true })
      expect(reads).toBe(before)
      const expressions = await format(['FLOOR(x)'], { wrap: true })
      const queries = await format(['SELECT FLOOR(x)'], { wrap: false })
      expect(expressions.get('FLOOR(x)')).toBe(`${name}(x)`)
      expect(queries.get('SELECT FLOOR(x)')).toBe(`SELECT ${name}(x)`)
      expect(reads).toBe(before + 1)
    }
    expect(warnings).toHaveLength(1)
  })

  test('strips the SELECT wrapper and maps each fragment to its canonical form', async () => {
    const capture: { sql?: string } = {}
    const executor = fakeExecutor(['SELECT 0, cityHash64(a, b)', 'SELECT 0, (n * 2) + 1'], capture)

    const map = await canonicalizeSqlFragments(executor, ['cityHash64(a,b)', 'n*2+1'], { wrap: true })

    expect(map.get('cityHash64(a,b)')).toBe('cityHash64(a, b)')
    expect(map.get('n*2+1')).toBe('(n * 2) + 1')
    expect(capture.sql).toContain("formatQuerySingleLineOrNull('SELECT 0, ' || fragment)")
  })

  test('does not wrap when formatting full queries', async () => {
    const capture: { sql?: string } = {}
    const executor = fakeExecutor(['SELECT a, count() GROUP BY a'], capture)

    const map = await canonicalizeSqlFragments(executor, ['SELECT a,count() GROUP BY a'], {
      wrap: false,
    })

    expect(map.get('SELECT a,count() GROUP BY a')).toBe('SELECT a, count() GROUP BY a')
    expect(capture.sql).toContain('formatQuerySingleLineOrNull(fragment)')
  })

  test('retries a fragment that did not format after `0,` bare, and omits one that never formats', async () => {
    const sqls: string[] = []
    const replies: Array<Array<string | null>> = [
      ['SELECT 0, cityHash64(a, b)', null, null],
      ['SELECT FLOOR(`from`)', null],
    ]
    const executor = {
      async query<T>(sql: string): Promise<T[]> {
        if (sql.includes('system.functions')) return TEST_REGISTRY_ROWS as unknown as T[]
        sqls.push(sql)
        return [{ formatted: formatted(replies[sqls.length - 1] ?? []) } as unknown as T]
      },
    } as unknown as ClickHouseExecutor

    const map = await canonicalizeSqlFragments(executor, ['cityHash64(a,b)', 'FLOOR(from)', '((bad'], { wrap: true })

    expect(map.get('cityHash64(a,b)')).toBe('cityHash64(a, b)')
    // The retried result resolves function names too.
    expect(map.get('FLOOR(from)')).toBe('floor(`from`)')
    expect(map.has('((bad')).toBe(false)
    expect(sqls).toHaveLength(2)
    expect(sqls[1]).toContain("formatQuerySingleLineOrNull('SELECT ' || fragment)")
    expect(sqls[1]).toContain("['FLOOR(from)', '((bad']")
  })

  test('does not retry a fragment led by all or distinct', async () => {
    const sqls: string[] = []
    const executor = {
      async query<T>(sql: string): Promise<T[]> {
        if (sql.includes('system.functions')) return [] as unknown as T[]
        sqls.push(sql)
        return [{ formatted: formatted(sqls.length === 1 ? [null, null, null, null] : ['SELECT `from`']) } as unknown as T]
      },
    } as unknown as ClickHouseExecutor

    const map = await canonicalizeSqlFragments(executor, ['all from', ' /* c */ DISTINCT from', 'from', '`all` from'], {
      wrap: true,
    })

    expect(sqls).toHaveLength(2)
    expect(sqls[1]).toContain("['from', '`all` from']")
    expect(map.has('all from')).toBe(false)
  })

  test('escapes quotes and backslashes, and dedupes blank/empty input', async () => {
    const capture: { sql?: string } = {}
    const executor = fakeExecutor(["SELECT 0, concat(a, 'x,y')"], capture)

    const map = await canonicalizeSqlFragments(executor, ["concat(a,'x,y')", '', '   '], { wrap: true })

    // Single-quote doubled, blanks dropped — a valid single-element array literal.
    expect(capture.sql).toContain("['concat(a,''x,y'')']")
    expect(map.get("concat(a,'x,y')")).toBe("concat(a, 'x,y')")
  })

  test('returns an empty map without querying when there is nothing to format', async () => {
    let called = false
    const executor = {
      async query() {
        called = true
        return []
      },
    } as unknown as ClickHouseExecutor

    const map = await canonicalizeSqlFragments(executor, ['', '  '], { wrap: true })

    expect(map.size).toBe(0)
    expect(called).toBe(false)
  })

  // Guards against overflowing ClickHouse's max_query_size (256 KiB) on a large
  // schema, which would throw and silently drop the whole run to string
  // comparison — the feature no-opping exactly where it's needed.
  test('splits large input into multiple bounded queries and merges the results', async () => {
    const sqls: string[] = []
    // Echo each literal in the received array back as `SELECT 0, ok`, so
    // every fragment maps to itself regardless of how batching splits them.
    const executor = {
      async query<T>(sql: string): Promise<T[]> {
        sqls.push(sql)
        if (sql.includes('system.functions')) return [] as unknown as T[]
        const literalCount = (sql.match(/'/g)?.length ?? 0) / 2
        return [{ formatted: Array.from({ length: literalCount }, () => [1, 'SELECT 0, ok']) } as unknown as T]
      },
    } as unknown as ClickHouseExecutor

    // ~40 bytes of literal each × 8000 ≈ 320 KB → forces several batches.
    const fragments = Array.from({ length: 8000 }, (_, i) => `expr_${i}_${'x'.repeat(30)}`)
    const map = await canonicalizeSqlFragments(executor, fragments, { wrap: true })

    expect(sqls.length).toBeGreaterThan(1)
    for (const sql of sqls) expect(sql.length).toBeLessThan(200_000)
    // Every distinct fragment was formatted across the batches.
    expect(map.size).toBe(fragments.length)
    expect(map.get(fragments[0]!)).toBe('ok')
    expect(map.get(fragments.at(-1)!)).toBe('ok')
  })

  test('resolves case-insensitive names and aliases like the server (#729)', async () => {
    // The formatter echoes the written names while the stored query carries
    // ClickHouse's canonical names; after registry normalization both agree.
    const writtenQuery =
      'SELECT FLOOR(toUnixTimestamp(ts) / 300) AS bucket, CEILING(x), LCASE(s) FROM drift_repro.events'
    const storedQuery =
      'SELECT floor(toUnixTimestamp(ts) / 300) AS bucket, ceil(x), lower(s) FROM drift_repro.events'
    const written = fakeExecutor([writtenQuery], {})
    const stored = fakeExecutor([storedQuery], {})

    const writtenMap = await canonicalizeSqlFragments(written, [writtenQuery], { wrap: false })
    const storedMap = await canonicalizeSqlFragments(stored, [storedQuery], { wrap: false })

    expect(writtenMap.get(writtenQuery)).toBe(storedMap.get(storedQuery))
    // Registered camelCase names keep their readable case in drift output.
    expect(writtenMap.get(writtenQuery)).toContain('toUnixTimestamp')
  })

  test('keeps case-sensitive function names distinct', async () => {
    // User-defined functions are case-sensitive: lowercasing them would hide
    // a real change between rv731_f and RV731_F.
    const a = fakeExecutor(['SELECT rv731_f(x)'], {})
    const b = fakeExecutor(['SELECT RV731_F(x)'], {})

    const mapA = await canonicalizeSqlFragments(a, ['SELECT rv731_f(x)'], { wrap: false })
    const mapB = await canonicalizeSqlFragments(b, ['SELECT RV731_F(x)'], { wrap: false })

    expect(mapA.get('SELECT rv731_f(x)')).toBe('SELECT rv731_f(x)')
    expect(mapB.get('SELECT RV731_F(x)')).toBe('SELECT RV731_F(x)')
    expect(mapA.get('SELECT rv731_f(x)')).not.toBe(mapB.get('SELECT RV731_F(x)'))
  })

  test('still formats when system.functions cannot be read', async () => {
    const executor = fakeExecutor(['SELECT FLOOR(x)'], {}, null)

    const map = await canonicalizeSqlFragments(executor, ['SELECT FLOOR(x)'], { wrap: false })

    // No registry, no name normalization — names stay exactly as formatted.
    expect(map.get('SELECT FLOOR(x)')).toBe('SELECT FLOOR(x)')
  })

  test('reports when system.functions cannot be read (#731 review)', async () => {
    const executor = fakeExecutor(['SELECT FLOOR(x)'], {}, null)
    const seen: unknown[] = []

    await canonicalizeSqlFragments(executor, ['SELECT FLOOR(x)'], {
      wrap: false,
      onRegistryUnavailable: (error) => seen.push(error),
    })

    expect(seen).toHaveLength(1)
    expect(seen[0]).toBeInstanceOf(Error)
  })

  test('normalizeFunctionNames leaves literals, quoted identifiers and aliases alone', () => {
    expect(
      normalizeFunctionNames("SELECT FLOOR(x) AS FLOOR, 'LOWER(' -- UPPER(\nFROM `MAX(`", TEST_REGISTRY)
    ).toBe("SELECT floor(x) AS FLOOR, 'LOWER(' -- UPPER(\nFROM `MAX(`")
    expect(normalizeFunctionNames('count ()', TEST_REGISTRY)).toBe('count ()')
    expect(normalizeFunctionNames('LCASE(s)', TEST_REGISTRY)).toBe('lower(s)')
    expect(normalizeFunctionNames('toUnixTimestamp(ts)', TEST_REGISTRY)).toBe('toUnixTimestamp(ts)')
  })

  test('normalizeFunctionNames leaves dot-qualified names as written (#731 review)', () => {
    // `analytics.FLOOR` names a parameterized view, not the built-in FLOOR:
    // rewriting it to `analytics.floor` would merge two different views.
    expect(normalizeFunctionNames('analytics.FLOOR(x = 1)', TEST_REGISTRY)).toBe('analytics.FLOOR(x = 1)')
    expect(normalizeFunctionNames('analytics.floor(x = 1)', TEST_REGISTRY)).toBe('analytics.floor(x = 1)')
    expect(normalizeFunctionNames('SELECT analytics.CEILING(x), FLOOR(y)', TEST_REGISTRY)).toBe(
      'SELECT analytics.CEILING(x), floor(y)'
    )
  })
})

test.each(['unavailable', 'ambiguous'])('%s storage analysis retains both formatted sides of a mismatch', async (kind) => {
  const expected = 'WITH c AS (SELECT 1 AS x) SELECT x FROM c UNION ALL SELECT x FROM c'
  const actual = 'WITH c AS (SELECT 1 AS x) SELECT x FROM c UNION ALL WITH c AS (SELECT 1 AS x) SELECT x FROM c'
  let attempts = 0
  const executor = fakeExecutor([expected, actual], {})
  const query = executor.query.bind(executor)
  executor.query = async <T>(sql: string): Promise<T[]> => {
    if (sql.startsWith('EXPLAIN SYNTAX')) {
      attempts += 1
      if (kind === 'ambiguous') return [{ explain: "SELECT '�'" }] as unknown as T[]
      throw new Error('analysis unavailable')
    }
    return query<T>(sql)
  }
  const map = await canonicalizeSqlFragments(executor, [expected, actual], {
    wrap: false, storedQueryPairs: [[expected, actual]],
  })
  expect(attempts).toBe(2)
  expect(map.get(expected)).toBe(expected)
  expect(map.get(actual)).toBe(actual)
  expect(map.get(expected)).not.toBe(map.get(actual))
})

test.each([
  ["') AS _subquery42)'", '', false],
  ['id', ' AS _subquery42', true],
  ['id', ' AS `_subquery42`', true],
  ['_subquery42', '', true],
])('EXPLAIN keeps authored names and literals in SELECT %s with subquery alias "%s"', async (column, alias, keep) => {
  const select = (suffix: string) =>
    `WITH c AS (SELECT 1 AS id) SELECT ${column} FROM c WHERE id IN ((SELECT 1)${suffix})`
  const input = select(alias)
  const explained = select(' AS _subquery42')
  expect(await analyze(input, explained)).toBe(keep ? explained : input)
})

test('scalar restoration keeps the body bound to its alias across server rewrites', async () => {
  const placeholder = '__scalarSubqueryResult(0)'
  const select = (a: string, b: string) => `WITH ${a} AS x, ${b} AS y SELECT x, y, '${placeholder} AS x'`
  const max = '(SELECT max(id) FROM t)'
  const min = '(SELECT min(id) FROM t)'
  const branch = select(placeholder, placeholder)
  const explained = `${branch} EXCEPT ALL ${branch}`
  for (const input of [select(max, min), select(min, max)]) {
    expect(await analyze(`${input} EXCEPT SELECT x, y, '${placeholder} AS x'`, explained)).toBe(`${input} EXCEPT ALL ${input}`)
  }
})

test.each(['SELECT', 'SELECT id,', 'SELECT DISTINCT'])('%s accepts identical scalar projections and rejects conflicts', async (prefix) => {
  const branch = `WITH (SELECT max(id) FROM t) AS m ${prefix} m AS x`
  const placeholder = `WITH __scalarSubqueryResult(0) AS m ${prefix} __scalarSubqueryResult(0) AS x`
  const explained = `${placeholder} INTERSECT ALL ${placeholder}`
  const expected = `${branch} INTERSECT ALL ${branch}`
  expect(await analyze(`${branch} INTERSECT ${prefix} m AS x`, explained)).toBe(expected)
  expect(await analyze(`${branch} INTERSECT ${branch}`, explained)).toBe(expected)
  for (const second of [branch.replace('max', 'min'), `${prefix} n AS x`, `${prefix} plus(m, 1) AS x`]) {
    const input = `${branch} INTERSECT ${second}`
    expect(await analyze(input, explained)).toBe(input)
  }
})

test('ambiguous or missing scalar bodies keep the full formatted input', async () => {
  const explained = 'WITH __scalarSubqueryResult(0) AS m SELECT m'
  const scalar = 'WITH (SELECT max(id) FROM t) AS m'
  for (const input of [
    'WITH tuple(1) AS m SELECT m',
    'WITH f(SELECT 1) AS m SELECT m',
    'WITH (SELECT 1) + 1 AS m SELECT m',
    `${scalar} SELECT (SELECT min(id) FROM t) AS other, m`,
    `${scalar} SELECT m, (SELECT min(id) FROM t)`,
    `${scalar} SELECT m UNION ALL WITH (SELECT min(id) FROM t) AS m SELECT m`,
    `${scalar} SELECT m FROM (SELECT 1 AS \`m\`)`,
    `${scalar} SELECT m FROM (WITH m AS (SELECT 1) SELECT * FROM m)`,
  ]) expect(await analyze(input, explained)).toBe(input)
})

test('an unnamed scalar placeholder only repeats the original WITH at matching top-level UNION boundaries', async () => {
  const original = 'WITH c AS (SELECT max(id) FROM t) '
  const stored = 'WITH c AS (SELECT __scalarSubqueryResult(0)) '
  const arm = "SELECT m, 'UNION ALL SELECT m'"
  const chain = (first: string, second = '', third = '') =>
    `${first}${arm} UNION ALL ${second}${arm} UNION DISTINCT ${third}${arm}`
  const input = chain(original)
  const explained = chain(stored, stored, stored)
  expect(await analyze(input, explained)).toBe(chain(original, original, original))
  expect(await analyze(input, chain(stored, '', stored))).toBe(chain(original, '', original))
  expect(await analyze(input, chain(stored, stored.replace('0', '1'), stored))).toBe(chain(original, '', original))
  expect(await analyze(input, explained.replace('DISTINCT', 'ALL'))).toBe(input)
  expect(await analyze(input, explained.split(' UNION DISTINCT')[0] ?? '')).toBe(input)
  const changed = original.replace('max', 'min')
  expect(await analyze(chain(original, changed), explained)).toBe(chain(original, changed, original))
})

async function analyze(input: string, explained: string) {
  const reply = [input]
  const executor = fakeExecutor(reply, {})
  executor.explainSyntax = async () => {
    reply[0] = explained
    return explained
  }
  const result = await canonicalizeSqlFragments(executor, [input], { wrap: false, storedQueryPairs: [[input, input]] })
  return result.get(input)
}
