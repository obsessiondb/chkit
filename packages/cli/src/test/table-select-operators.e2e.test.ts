import { expect, test } from 'bun:test'
import { waitForTable } from './e2e-testkit.js'
import { withSelect } from './table-select-fixture.js'

test('initial SELECT distinguishes operators and identifiers from clauses', withSelect(
  async ({ loadExpressions, executor, database, ids }) => {
    const expressions = [
      ['membership', 'WITH (1,2) AS settings SELECT 2 GLOBAL IN settings id', [1]],
      ['pattern', "WITH 'abc' AS settings SELECT 'abc' LIKE settings id", [1]],
      ['comparison', "WITH 'a' AS settings SELECT 'a' NOT ILIKE settings id", [0]],
      ['division', 'WITH 2 AS settings SELECT 7 DIV settings id, n = 1 AS same FROM (SELECT 1 AS n)', [3]],
      ['product', 'SELECT a * settings id, n = 1 AS same FROM (SELECT 3 AS a, 5 AS settings, 1 AS n)', [15]],
      ['arithmetic', 'SELECT a + settings id, n = 1 AS same FROM (SELECT 2 AS a, 5 AS settings, 1 AS n)', [7]],
    ] as const
    const partitioned = {
      limited: 'SELECT number AS id, number AS from FROM numbers(128) LIMIT 1 BY id, from',
      cte: 'WITH `on` AS (SELECT number AS id FROM numbers(128)) SELECT * FROM on',
      filtered: 'SELECT number AS id FROM (SELECT number, 1 AS `on` FROM numbers(128)) WHERE on',
      compared: 'SELECT number AS id FROM (SELECT number, 1 AS `from` FROM numbers(128)) WHERE 1 = from',
      logical: 'SELECT number AS id FROM (SELECT number, 1 AS `on` FROM numbers(128)) WHERE number < 128 AND on',
      product: 'SELECT number AS id FROM (SELECT number, 1 AS `from` FROM numbers(128)) ORDER BY 2 * from',
    }
    await loadExpressions(expressions, partitioned)
    for (const key of Object.keys(partitioned)) {
      const name = `expr_keys_${key}`
      await waitForTable(executor, database, name)
      expect(await executor.query(`SELECT toUInt32(count()) AS n FROM ${database}.${name}`)).toEqual([{ n: 128 }])
    }
    for (const [name, , expected] of expressions) {
      await waitForTable(executor, database, `expr_${name}`)
      expect(await ids(`${database}.expr_${name}`), name).toEqual(expected.map((value) => ({ value })))
    }
  }
), 180_000)
