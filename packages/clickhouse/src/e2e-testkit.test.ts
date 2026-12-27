import { afterEach, describe, expect, test } from 'bun:test'

import { createDatabase, getLiveEnv, LOCAL_STACK_ENV, runOnceVisible } from './e2e-testkit.js'
import type { ClickHouseExecutor } from './index.js'

function failingThen<T>(errors: Error[], value: T): { run: () => Promise<T>; calls: () => number } {
  let calls = 0
  return {
    run: async () => {
      const error = errors[calls]
      calls += 1
      if (error) throw error
      return value
    },
    calls: () => calls,
  }
}

describe('getLiveEnv', () => {
  const names = ['CHKIT_E2E_TARGET', 'CLICKHOUSE_HOST', 'CLICKHOUSE_URL', 'CLICKHOUSE_PASSWORD', 'CLICKHOUSE_USER', 'CLICKHOUSE_DB']
  const before = names.map((name) => [name, process.env[name]] as const)
  const setEnv = (values: Record<string, string>) => {
    for (const name of names) delete process.env[name]
    Object.assign(process.env, values)
  }
  afterEach(() => setEnv(Object.fromEntries(before.filter((entry): entry is [string, string] => entry[1] !== undefined))))

  test('ignores an inherited server', () => {
    setEnv({ CLICKHOUSE_HOST: 'example.invalid', CLICKHOUSE_PASSWORD: 'other' })
    expect(getLiveEnv()).toEqual(LOCAL_STACK_ENV)
  })

  test('reads CLICKHOUSE_* for the ObsessionDB target, and throws without a server or password', () => {
    setEnv({ CHKIT_E2E_TARGET: 'obsessiondb' })
    expect(() => getLiveEnv()).toThrow('CLICKHOUSE_HOST')
    process.env.CLICKHOUSE_HOST = 'example.invalid'
    expect(() => getLiveEnv()).toThrow('CLICKHOUSE_PASSWORD')
    process.env.CLICKHOUSE_PASSWORD = 'pw'
    expect(getLiveEnv()).toMatchObject({ clickhouseUrl: 'https://example.invalid', clickhousePassword: 'pw' })
  })
})

test('createDatabase waits until both replicas dropped the old database, then until both list the new one', async () => {
  const listed = [1, 0, 0, 1, 2]
  const executor = {
    command: async () => {
      expect(listed).toEqual([0, 1, 2])
    },
    query: async (sql: string) =>
      sql.includes('system.databases') ? [{ listed: listed.shift() }] : [{ replicas: 2 }],
  } as unknown as ClickHouseExecutor

  await createDatabase(executor, 'db')
  expect(listed).toEqual([])
})

describe('runOnceVisible (#712)', () => {
  test('re-runs a statement while a replica answers UNKNOWN_TABLE or UNKNOWN_DATABASE', async () => {
    const statement = failingThen(
      [
        Object.assign(new Error('Table db.t does not exist.'), { type: 'UNKNOWN_TABLE' }),
        new Error('Code: 81. DB::Exception: Database db does not exist. (UNKNOWN_DATABASE)'),
      ],
      'done',
    )

    expect(await runOnceVisible(statement.run, { intervalMs: 1 })).toBe('done')
    expect(statement.calls()).toBe(3)
  })

  test('throws any other error at once', async () => {
    const statement = failingThen([new Error('Code: 57. Table already exists. (TABLE_ALREADY_EXISTS)')], 'done')

    await expect(runOnceVisible(statement.run, { intervalMs: 1 })).rejects.toThrow('TABLE_ALREADY_EXISTS')
    expect(statement.calls()).toBe(1)
  })

  test('throws the last not-yet-visible error at the deadline', async () => {
    const statement = failingThen(Array(1_000).fill(new Error('(UNKNOWN_TABLE)')), 'done')

    await expect(runOnceVisible(statement.run, { timeoutMs: 20, intervalMs: 5 })).rejects.toThrow('UNKNOWN_TABLE')
  })
})
