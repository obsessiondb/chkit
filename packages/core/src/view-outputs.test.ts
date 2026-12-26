import { describe, expect, test } from 'bun:test'

import { assertViewOutputsInTarget } from './index.js'

const column = (name: string, default_type = '') => ({ name, default_type })

// The reads of a view app.mv whose target has the column id, and what each DESCRIBE asked for.
function server(outputs: string[], ddl: string | undefined) {
  const described: string[] = []
  const query = async (sql: string) => {
    if (!sql.startsWith('DESCRIBE TABLE ')) return ddl === undefined ? [] : [{ database: 'app', ddl }]
    described.push(sql.slice('DESCRIBE TABLE '.length))
    if (described.length === 1) return [column('id'), column('day', 'MATERIALIZED'), column('label', 'ALIAS')]
    return outputs.map((name) => column(name))
  }
  return { described, query: query as <T>(sql: string) => Promise<T[]> }
}

const target = 'CREATE MATERIALIZED VIEW app.mv TO app.out (`id` UInt64) AS SELECT id FROM app.src'
const modify = (query: string) => `ALTER TABLE app.mv MODIFY QUERY\n${query};`

describe('assertViewOutputsInTarget', () => {
  test('compares only the query of the statement with the target', async () => {
    const { described, query } = server(['id'], target)
    await assertViewOutputsInTarget(modify("SELECT id FROM app.src WHERE s = ' MODIFY QUERY ;'"), query)
    expect(described).toEqual(['app.out', "view(SELECT * FROM (\nSELECT id FROM app.src WHERE s = ' MODIFY QUERY ;'\n))"])
  })

  test.each(['ID', 'day', 'label'])('refuses the output %s', async (name) => {
    await expect(assertViewOutputsInTarget(modify('SELECT 1'), server([name], target).query)).rejects.toThrow(
      `The new query of app.mv outputs "${name}", but its target app.out has no such column`
    )
  })

  test.each([undefined, ''])('refuses a view whose statement this user cannot see (%p)', async (ddl) => {
    await expect(assertViewOutputsInTarget(modify('SELECT 1'), server([], ddl).query)).rejects.toThrow(
      'lacks the grant SHOW COLUMNS ON app.mv'
    )
  })

  test('skips a view that stores its own rows', async () => {
    const { described, query } = server(['x'], 'CREATE MATERIALIZED VIEW app.mv (`x` UInt8) ENGINE = Memory AS SELECT 1 AS x')
    await assertViewOutputsInTarget(modify('SELECT 1 AS x'), query)
    expect(described).toEqual([])
  })
})
