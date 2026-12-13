import { expect, test } from 'bun:test'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'
import { rawTable, toCreateSQL } from '@chkit/core'

import { createPrefix, createStatelessLiveExecutor, dropDatabase, formatTestDiagnostic, quoteIdent, waitForTable } from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'
import { WORKSPACE_ROOT } from './testkit.test.js'

test('native Sync through the published Node CLI commits, resumes, and isolates a range backfill', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chkit-sync-effect-node-'))
  const database = createPrefix('sync_effect_node')
  const admin = createStatelessLiveExecutor(LOCAL_STACK_ENV)
  const landing = rawTable({ database, name: 'events_raw' })
  const target = `${quoteIdent(database)}.${quoteIdent(landing.name)}`
  const from = '2020-01-01T00:00:00.000Z'
  const to = '2020-02-01T00:00:00.000Z'
  const configPath = join(directory, 'clickhouse.config.ts')
  const run = (...command: string[]) => {
    const result = spawnWithTimeout([
      'node', join(WORKSPACE_ROOT, 'packages/cli/dist/bin/chkit.js'),
      'sync', ...command, '--json', '--config', configPath,
    ], { cwd: directory, timeoutMs: 15_000 })
    expect(result.exitCode, formatTestDiagnostic(`sync ${command.join(' ')}`, result)).toBe(0)
    return JSON.parse(result.stdout)
  }

  try {
    await admin.command(`CREATE DATABASE ${quoteIdent(database)}`)
    await admin.command(toCreateSQL(landing))
    await waitForTable(admin, database, landing.name)
    await symlink(join(WORKSPACE_ROOT, 'node_modules'), join(directory, 'node_modules'), 'dir')
    await writeFile(join(directory, 'entry.ts'), `
import { rawTable } from '@chkit/core'
import { definePipeline, rawRows } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

export const events = rawTable({ database: ${JSON.stringify(database)}, name: 'events_raw' })
const cursor = Sync.cursorState({ id: 'fixture.cursor', version: 1, schema: Schema.Struct({ page: Schema.NumberFromString }) })

export const pipeline = definePipeline({ id: 'fixture', streams: [Sync.defineStream({
  id: 'fixture.events', destination: events,
  incremental: {
    ...cursor,
    plan({ state, range }) { return { page: state?.page ?? 0, from: range?.from.toISOString(), to: range?.to.toISOString() } },
  },
  read({ selection, emit, checkpoint }) {
    return Effect.gen(function* () {
      const page = selection.page + 1
      const id = (selection.from ? 'history:' : 'regular:') + page
      yield* emit(rawRows([{ id, from: selection.from, to: selection.to }], (row) => row.id))
      yield* checkpoint({ page })
    })
  },
})] })
`)
    await writeFile(configPath, `
import { defineConfig } from '@chkit/core'
import { sync } from '@chkit/plugin-sync'

export default defineConfig({
  entry: './entry.ts',
  plugins: [sync({ journalTable: 'sync_journal' })],
  clickhouse: ${JSON.stringify({
    url: LOCAL_STACK_ENV.clickhouseUrl,
    username: LOCAL_STACK_ENV.clickhouseUser,
    password: LOCAL_STACK_ENV.clickhousePassword,
    database,
  })},
})
`)

    expect(run('run')).toMatchObject({ ok: true, streams: [{ namespaceId: 'fixture.events', rows: 1, checkpointVersion: 1 }] })
    const initialStatus = run('status')
    expect(initialStatus).toMatchObject({ ok: true, streams: [{ checkpointVersion: 1, checkpoint: { state: { page: '1' } } }] })
    expect(run('run', '--backfill', 'old', '--from', from, '--to', to)).toMatchObject({
      ok: true, streams: [{ namespaceId: 'fixture.events#backfill:old', rows: 1, checkpointVersion: 1 }],
    })
    expect(run('status')).toEqual(initialStatus)
    expect(run('run')).toMatchObject({ ok: true, streams: [{ rows: 1, checkpointVersion: 2 }] })
    expect(run('status')).toMatchObject({ ok: true, streams: [{ checkpointVersion: 2, checkpoint: { state: { page: '2' } } }] })
    expect(run('doctor')).toMatchObject({
      ok: true, streams: [{ report: { namespaceId: 'fixture.events', healthy: true, runs: 2, checkpoint: { version: 2 } } }],
    })
    expect(run('doctor', '--backfill', 'old')).toMatchObject({
      ok: true, streams: [{ report: { namespaceId: 'fixture.events#backfill:old', healthy: true, runs: 1, checkpoint: { version: 1 } } }],
    })
    expect(await admin.query(`SELECT id FROM ${target} FINAL ORDER BY id`)).toEqual([
      { id: 'history:1' }, { id: 'regular:1' }, { id: 'regular:2' },
    ])
    expect(await admin.query(`SELECT raw.from::String AS range_start, raw.to::String AS range_end FROM ${target} FINAL WHERE id = 'history:1'`)).toEqual([
      { range_start: from, range_end: to },
    ])
  } finally {
    await dropDatabase(admin, database)
    await Promise.all([admin.close(), rm(directory, { recursive: true, force: true })])
  }
}, 30_000)
