import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { createLiveExecutor, createPrefix, dropDatabase, getLiveEnv } from './e2e-testkit.js'

const SCRIPT = join(import.meta.dir, '../../../scripts/with-test-database.ts')

test('a run drops only what its generated prefixes name, and fails on any other recorded line', async () => {
  const db = createLiveExecutor(getLiveEnv())
  const bystander = `${createPrefix('bystander')}db`
  const [ts, py] = [createPrefix('wrapped'), createPrefix('py_wrapped').replace(/\d+_$/, '0a1b2c3d_')]
  const truncated = bystander.slice(0, -4)
  try {
    for (const name of [bystander, `${ts}db`, `${py}db`]) await db.command(`CREATE DATABASE ${name}`)
    const lines = [ts, '', 'chkit_e2e_', truncated, py]
    const run = Bun.spawn(['bun', '--conditions=source', SCRIPT, `printf '${lines.join('\\n')}\\n' >> "$CHKIT_TEST_PREFIX_FILE"`], { stdout: 'pipe', stderr: 'pipe' })
    const stderr = await new Response(run.stderr).text()

    expect(await run.exited, stderr).toBe(1)
    for (const line of ['', 'chkit_e2e_', truncated]) expect(stderr).toContain(`${JSON.stringify(line)} stands for: not a generated prefix`)
    expect(stderr.match(/Not cleaned up/g)).toHaveLength(3)
    const left = await db.query<{ name: string }>(`SELECT name FROM system.databases WHERE name IN ('${bystander}', '${ts}db', '${py}db')`)
    expect(left.map(({ name }) => name)).toEqual([bystander])
  } finally {
    for (const name of [bystander, `${ts}db`, `${py}db`]) await dropDatabase(db, name)
    await db.close()
  }
}, 60_000)
