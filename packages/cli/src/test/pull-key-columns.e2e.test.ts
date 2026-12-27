import { expect, onTestFinished, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'
import { createFixture } from './drift-fixture.js'
import { createStatelessLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic, waitForTable } from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'

// Always on the local stack: once the stored key loses the quotes around `true`,
// an ObsessionDB server that restarts can neither load nor drop the table, and
// every read of system.tables on it fails.
test('pull --force preserves the existing file when ClickHouse loses key quotes', async () => {
  const database = createPrefix('key_pull')
  const db = createStatelessLiveExecutor(LOCAL_STACK_ENV)
  const { dir, configPath, schemaPath } = await createFixture({ database, usersTableName: 'events', env: LOCAL_STACK_ENV })
  // Unlike `finally`, this also runs when the test times out. A session would still be locked then, so db has none.
  onTestFinished(async () => {
    await dropDatabase(db, database)
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const outFile = resolve(dir, 'pulled.ts')
  const run = (code: number, ...args: string[]) => {
    const result = spawnWithTimeout(
      // The one test of `chkit pull` on Node, which loads the config through jiti.
      ['node', resolve(import.meta.dir, '../../dist/bin/chkit.js'), ...args, '--config', configPath, '--json'],
      { cwd: dir, env: { CI: '1' } }
    )
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(code)
    return JSON.parse(result.stdout)
  }
  await db.command(`CREATE DATABASE ${database}`)
  await writeFile(schemaPath, `
    import { schema, table } from '${resolve(import.meta.dir, '../../../core/dist/index.js')}'
    export default schema(table({
      database: '${database}', name: 'events', engine: 'MergeTree',
      columns: [{ name: 'id', type: 'UInt64' }, { name: 'true', type: 'UInt8' }],
      orderBy: ['true', 'cityHash64(id, \`true\`)'],
    }))
  `)
  run(0, 'generate', '--name', 'init')
  run(0, 'migrate', '--execute')
  await waitForTable(db, database, 'events')
  const [row] = await db.query<{ sorting_key: string }>(
    `SELECT sorting_key FROM system.tables WHERE database = '${database}' AND name = 'events'`
  )
  expect(row?.sorting_key).toBe('true, cityHash64(id, true)')
  await writeFile(outFile, '// existing\n')
  const pulled = run(1, 'pull', '--database', database, '--out-file', outFile, '--force')
  expect(pulled.error).toContain(`${database}.events`)
  expect(await readFile(outFile, 'utf8')).toBe('// existing\n')
  const check = run(1, 'check')
  expect(check.ok).toBe(false)
  expect(check.warnings.join(' ')).toContain(`${database}.events.orderBy`)
}, 60_000)
