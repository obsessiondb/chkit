import { expect, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createFixture } from './drift-fixture.js'
import {
  createLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic, getLiveEnv, waitForTable,
} from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'

test('pull --force preserves the existing file when ClickHouse loses key quotes', async () => {
  const database = createPrefix('key_pull')
  const db = createLiveExecutor(getLiveEnv())
  const { dir, configPath, schemaPath } = await createFixture({ database, usersTableName: 'events' })
  const outFile = resolve(dir, 'pulled.ts')
  const run = (code: number, ...args: string[]) => {
    const result = spawnWithTimeout(
      ['node', resolve(import.meta.dir, '../../dist/bin/chkit.js'), ...args, '--config', configPath, '--json'],
      { cwd: dir, env: { CI: '1' } }
    )
    expect(result.exitCode, formatTestDiagnostic(args.join(' '), result)).toBe(code)
    return JSON.parse(result.stdout)
  }
  try {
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
    const quoted = row?.sorting_key.includes('`true`')
    await writeFile(outFile, '// existing\n')
    const pulled = run(quoted ? 0 : 1, 'pull', '--database', database, '--out-file', outFile, '--force')
    const content = await readFile(outFile, 'utf8')
    if (quoted) {
      expect(content).toContain('cityHash64(id, `true`)')
    } else {
      expect(pulled.error).toContain(`${database}.events`)
      expect(content).toBe('// existing\n')
    }
    const check = run(quoted ? 0 : 1, 'check')
    expect(check.ok).toBe(quoted)
    if (!quoted) expect(check.warnings.join(' ')).toContain(`${database}.events.orderBy`)
  } finally {
    await dropDatabase(db, database)
    await db.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 60_000)
