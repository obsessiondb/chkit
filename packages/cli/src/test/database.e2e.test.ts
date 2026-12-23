import { expect, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createSnapshot, database, toCreateSQL } from '@chkit/core'
import { buildDriftPayload } from '../commands/drift/payload.js'
import {
  createLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic, getLiveEnv, pollUntil, runCli,
} from './e2e-testkit.js'
import { CORE_ENTRY, createFixture, PULL_PLUGIN_ENTRY } from './testkit.test'

test('drift and pull distinguish an empty database from a missing one', async () => {
  const env = getLiveEnv()
  const db = createLiveExecutor(env)
  const name = createPrefix('empty')
  const fixture = await createFixture()
  const declaration = database({ name })
  const drift = (engine?: string) =>
    buildDriftPayload({}, fixture.metaDir, createSnapshot([database({ name, engine })]), undefined, db)
  try {
    expect((await drift()).missing).toEqual([`database:${name}`])
    await db.command(toCreateSQL(declaration))
    const visible = await pollUntil(() => drift(), (result) => !result.drifted)
    expect(visible.drifted).toBe(false)
    expect(visible.actualCount).toBe(1)
    const mismatch = await drift('DifferentEngine')
    expect(mismatch.drifted).toBe(true)
    expect(mismatch.objectDrift[0]?.code).toBe('database_engine_mismatch')

    const connection = {
      url: env.clickhouseUrl, username: env.clickhouseUser,
      password: env.clickhousePassword, database: env.clickhouseDatabase,
    }
    await writeFile(fixture.configPath, `import { pull } from '${PULL_PLUGIN_ENTRY}'
export default { clickhouse: ${JSON.stringify(connection)}, plugins: [pull()] }`)
    const pulled = runCli(fixture.dir, ['pull', '--database', name, '--out-file', './pulled.ts', '--json'])
    expect(pulled.exitCode, formatTestDiagnostic('pull empty database', pulled)).toBe(0)
    const path = join(fixture.dir, 'pulled.ts')
    const content = await readFile(path, 'utf8')
    await writeFile(path, content.replace("'@chkit/core'", JSON.stringify(CORE_ENTRY)))
    expect((await import(path)).default).toEqual([declaration])
  } finally {
    await dropDatabase(db, name)
    await db.close()
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 60000)
