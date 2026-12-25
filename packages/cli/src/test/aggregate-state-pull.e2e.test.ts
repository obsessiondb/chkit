import { expect, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createFixture } from './drift-fixture.js'
import {
  CORE_ENTRY, createJournalTableName, createLiveExecutor, createPrefix, dropDatabase, formatTestDiagnostic,
  getLiveEnv, quoteIdent, waitForTable,
} from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'

test('pull and replay preserve mixed aggregate state versions in a fresh database', async () => {
  const db = createLiveExecutor(getLiveEnv())
  const prefix = createPrefix('agg_state')
  const source = `${prefix}source`
  const target = `${prefix}target`
  const fixture = await createFixture({ database: target, usersTableName: 'states' })
  const journal = createJournalTableName('agg_state')
  function run(...args: string[]) {
    const result = spawnWithTimeout(
      ['node', join(import.meta.dir, '../../dist/bin/chkit.js'), ...args, '--config', fixture.configPath, '--json'],
      { cwd: fixture.dir, env: { CHKIT_JOURNAL_TABLE: journal } }
    )
    if (result.exitCode !== 0) throw new Error(formatTestDiagnostic(args.join(' '), result))
    return JSON.parse(result.stdout)
  }
  const columns = (database: string) => db.query<{ name: string; type: string }>(
    `SELECT name, type FROM system.columns WHERE database = '${database}' AND table = 'states' ORDER BY name`)
  try {
    await db.command(`CREATE DATABASE ${quoteIdent(source)}`)
    await db.command(`CREATE DATABASE ${quoteIdent(target)}`)
    await db.command(`CREATE TABLE ${quoteIdent(source)}.states (
      id UInt64,
      implicit AggregateFunction(uniq, UInt64),
      zero AggregateFunction(0, uniq, UInt64),
      one AggregateFunction(1, uniq, UInt64),
      two AggregateFunction(2, uniq, UInt64),
      filtered AggregateFunction(0, uniqIf, UInt64, UInt8),
      optional AggregateFunction(0, uniqOrNull, UInt64),
      nested Array(AggregateFunction(0, uniq, UInt64)),
      mixed Tuple(a Array(AggregateFunction(0, groupConcat(';'), String)), b Map(UInt16, AggregateFunction(0, uniq, UInt64))),
      deterministic AggregateFunction(0, quantileDeterministicIf(0.5), UInt64, UInt64, UInt8),
      arrays AggregateFunction(0, sumMapIf, Array(UInt8), Array(UInt64), UInt8),
      by_key AggregateFunction(sumMap, Map(UInt8, UInt64)),
      limited AggregateFunction(groupConcat(',', 3), String),
      resampled AggregateFunction(0, groupConcatResample(';', 0, 10, 1), String, UInt64),
      bounded AggregateFunction(groupConcatResample(';', 3, 0, 10, 1), String, UInt64),
      exact AggregateFunction(uniqExact, UInt64),
      label Enum8('AggregateFunction(uniq, UInt64)' = 1)
    ) ENGINE = MergeTree ORDER BY id`)
    await waitForTable(db, source, 'states')
    const original = await columns(source)
    expect(original).toHaveLength(17)
    run('pull', '--database', source, '--out-file', fixture.schemaPath, '--force')
    const pulled = await readFile(fixture.schemaPath, 'utf8')
    for (const fn of [
      'uniq, UInt64', 'uniqIf, UInt64, UInt8', 'uniqOrNull, UInt64', "groupConcat(';'), String",
      'quantileDeterministicIf(0.5), UInt64, UInt64, UInt8', 'sumMapIf, Array(UInt8), Array(UInt64), UInt8',
      "groupConcatResample(';', 0, 10, 1), String, UInt64",
    ]) {
      expect(pulled).toContain(`AggregateFunction(0, ${fn})`)
    }
    expect(pulled).toContain('AggregateFunction(sumMap, Map(UInt8, UInt64))')
    expect(pulled).toContain("AggregateFunction(groupConcat(',', 3), String)")
    expect(pulled).toContain("AggregateFunction(groupConcatResample(';', 3, 0, 10, 1), String, UInt64)")
    expect(pulled).toContain('AggregateFunction(uniqExact, UInt64)')
    await writeFile(fixture.schemaPath, pulled.replace("'@chkit/core'", JSON.stringify(CORE_ENTRY)).replaceAll(source, target))
    run('generate')
    run('migrate', '--apply')
    await waitForTable(db, target, 'states')
    expect(await columns(target)).toEqual(original)
    expect(run('check', '--strict', '--table', `${target}.states`)).toMatchObject({ ok: true, drifted: false })
  } finally {
    await dropDatabase(db, source)
    await dropDatabase(db, target)
    await db.close()
    await rm(fixture.dir, { recursive: true, force: true })
  }
}, 240_000)
