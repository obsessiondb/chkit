import { expect, test } from 'bun:test'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { LOCAL_STACK_ENV } from '@chkit/clickhouse/e2e-testkit'
import { rawTable, toCreateSQL } from '@chkit/core'

import { createPrefix, createStatelessLiveExecutor, dropDatabase, formatTestDiagnostic, quoteIdent, waitForTable } from './e2e-testkit.js'
import { spawnWithTimeout } from './spawn-cli.js'

const ROOT = resolve(import.meta.dir, '../../../..')

test('published Node Sync CLI discovers, selects, and recovers individual partitions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chkit-sync-partitions-node-'))
  const database = createPrefix('sync_partitions_node')
  const admin = createStatelessLiveExecutor(LOCAL_STACK_ENV)
  const landing = rawTable({ database, name: 'messages_raw' })
  const configPath = join(directory, 'clickhouse.config.ts')
  const tag = ['--tag', 'stream:fixture.mail']
  const a = ['--partition', 'mailbox-a']
  const b = ['--partition', 'mailbox-b']
  const range = ['--backfill', 'old', '--from', '2020-01-01T00:00:00Z', '--to', '2020-02-01T00:00:00Z']

  const runWithDiscovery = (discovery: string, exitCode: number, ...command: string[]) => {
    // Node for the commands that run or repair streams; Bun, which starts faster, for those that only report.
    const result = spawnWithTimeout([
      ['run', 'repair'].includes(command[0] ?? '') ? 'node' : 'bun', join(ROOT, 'packages/cli/dist/bin/chkit.js'), 'sync', ...command, '--json', '--config', configPath,
    ], { cwd: directory, timeoutMs: 15_000, env: { SYNC_TEST_DISCOVERY: discovery } })
    expect(result.exitCode, formatTestDiagnostic(`sync ${command.join(' ')}`, result)).toBe(exitCode)
    return JSON.parse(result.stdout)
  }
  const run = (exitCode: number, ...command: string[]) => runWithDiscovery('all', exitCode, ...command)

  try {
    await admin.command(`CREATE DATABASE ${quoteIdent(database)}`)
    await admin.command(toCreateSQL(landing))
    await waitForTable(admin, database, landing.name)
    await symlink(join(ROOT, 'node_modules'), join(directory, 'node_modules'), 'dir')
    await writeProject(directory, configPath, database)

    const partitions = run(0, 'list', ...a, ...b).streams[0].partitions as Array<{ key: string; namespaceId: string }>
    expect(partitions).toEqual([
      { key: 'mailbox-a', namespaceId: expect.any(String) },
      { key: 'mailbox-b', namespaceId: expect.any(String) },
    ])
    expect(partitions[0]?.namespaceId).not.toBe(partitions[1]?.namespaceId)
    const [namespaceA, namespaceB] = partitions.map(({ namespaceId }) => namespaceId)
    expect(run(0, 'list').streams).toEqual([
      expect.objectContaining({ streamId: 'fixture.mail', partitions }),
      { streamId: 'fixture.legacy', pipelineId: 'fixture', destination: `${database}.messages_raw`, strategy: 'chkit.full_sync@1', tags: ['pipeline:fixture', 'stream:fixture.legacy'] },
    ])
    expect(runWithDiscovery('offline', 1, 'list')).toMatchObject({ ok: false, streams: [
      { streamId: 'fixture.mail', partitions: [], error: 'Could not discover partitions for stream "fixture.mail" (inventory failed).' },
      { streamId: 'fixture.legacy' },
    ] })
    expect(runWithDiscovery('offline', 1, 'list', ...a)).toMatchObject({ ok: false, error: expect.stringContaining('fixture.mail') })
    expect(runWithDiscovery('offline', 1, 'run', ...a)).toMatchObject({ ok: false, error: expect.stringContaining('fixture.mail') })
    expect(run(2, 'list', ...a, ...a)).toMatchObject({ ok: false, error: expect.stringContaining('--partition') })
    expect(run(2, 'run', ...a, '--partition', 'unknown')).toMatchObject({ ok: false, error: expect.stringContaining('unknown') })
    expect(await admin.query(`SELECT name FROM system.tables WHERE database = '${database}' AND name = 'sync_journal'`)).toEqual([])

    const partial = run(1, 'run', ...a, ...b)
    expect(partial).toMatchObject({ ok: false, streams: [
      { streamId: 'fixture.mail', partitionKey: 'mailbox-a', namespaceId: namespaceA, outcome: 'succeeded', rows: 1, checkpointVersion: 1 },
      { streamId: 'fixture.mail', partitionKey: 'mailbox-b', namespaceId: namespaceB, outcome: 'failed', rows: 0, checkpointVersion: 0, error: expect.stringContaining('mailbox offline') },
    ] })

    expect(run(0, 'status', ...tag)).toMatchObject({ streams: [
      { partitionKey: 'mailbox-a', namespaceId: namespaceA, checkpointVersion: 1, checkpoint: { state: { page: '1' } } },
      { partitionKey: 'mailbox-b', namespaceId: namespaceB, checkpointVersion: 0, checkpoint: null },
    ] })

    const backfill = run(0, 'run', ...tag, ...a, ...range)
    const backfillNamespace = backfill.streams[0].namespaceId
    expect(backfillNamespace).not.toBe(namespaceA)
    expect(run(0, 'status', ...tag, ...a, '--backfill', 'old')).toMatchObject({ streams: [
      { partitionKey: 'mailbox-a', namespaceId: backfillNamespace, checkpointVersion: 1 },
    ] })
    const equivalentRange = ['--backfill', 'old', '--from', '2020-01-01T01:00:00+01:00', '--to', '2020-02-01']
    expect(run(0, 'run', ...tag, ...a, ...equivalentRange)).toMatchObject({ streams: [{ namespaceId: backfillNamespace, checkpointVersion: 2 }] })
    expect(run(1, 'run', ...tag, ...a, '--backfill', 'old', '--from', '2020-01-02', '--to', '2020-02-01')).toMatchObject({ streams: [
      { namespaceId: backfillNamespace, outcome: 'failed', rows: 0, error: expect.stringMatching(/bounds|range/i) },
    ] })

    const inspectFacts = () => admin.query(`SELECT count() AS facts FROM ${quoteIdent(database)}.sync_journal`)
    const inspectTables = () => admin.query(`SELECT name FROM system.tables WHERE database = '${database}' ORDER BY name`)
    const beforeInspection = await Promise.all([inspectFacts(), inspectTables()])
    expect(runWithDiscovery('retired', 2, 'list', ...tag, ...a)).toMatchObject({ error: expect.stringContaining('mailbox-a') })
    expect(runWithDiscovery('retired', 0, 'status', ...tag, ...a)).toMatchObject({ streams: [{ namespaceId: namespaceA, checkpointVersion: 1 }] })
    expect(runWithDiscovery('offline', 0, 'doctor', ...tag, ...a, '--backfill', 'old')).toMatchObject({ streams: [
      { partitionKey: 'mailbox-a', report: { namespaceId: backfillNamespace, healthy: true, checkpoint: { version: 2 } } },
    ] })

    for (const command of ['doctor', 'status', 'repair']) {
      expect(runWithDiscovery('offline', 1, command)).toMatchObject({
        ok: false, streams: [{ streamId: 'fixture.legacy' }],
        discoveryErrors: [{ streamId: 'fixture.mail', hint: expect.stringContaining('--partition') }],
      })
    }
    const preview = run(0, 'repair', ...tag).streams
    expect(preview).toMatchObject([
      { namespaceId: namespaceA, plan: { namespaceId: namespaceA, healthy: true } },
      { namespaceId: namespaceB, plan: { namespaceId: namespaceB, healthy: true } },
    ])
    const fingerprint = preview[0].plan.fingerprint
    expect(runWithDiscovery('offline', 1, 'repair', '--apply', fingerprint)).toMatchObject({
      ok: false, error: expect.stringContaining('Could not discover'),
    })
    expect(run(2, 'repair', ...tag, '--apply', fingerprint)).toMatchObject({ error: expect.stringContaining('one selected namespace') })
    expect(run(1, 'repair', ...tag, ...b, '--apply', fingerprint)).toMatchObject({ error: expect.stringContaining('changed since review') })
    expect(runWithDiscovery('offline', 0, 'repair', ...tag, ...a, '--apply', fingerprint)).toMatchObject({ streams: [{ namespaceId: namespaceA, applied: false }] })
    expect(await Promise.all([inspectFacts(), inspectTables()])).toEqual(beforeInspection)
  } finally {
    await dropDatabase(admin, database)
    await Promise.all([admin.close(), rm(directory, { recursive: true, force: true })])
  }
}, 60_000)

async function writeProject(directory: string, configPath: string, database: string): Promise<void> {
  await writeFile(join(directory, 'entry.ts'), `
import { rawTable } from '@chkit/core'
import { definePipeline, rawRows } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

export const messages = rawTable({ database: ${JSON.stringify(database)}, name: 'messages_raw' })
const cursor = Sync.cursorState({ id: 'fixture.mail.cursor', version: 1, schema: Schema.Struct({ page: Schema.NumberFromString }) })
export const pipeline = definePipeline({ id: 'fixture', streams: [
  Sync.definePartitionedStream({
    id: 'fixture.mail', destination: messages, incremental: cursor,
    partitions: {
      maxKeys: 2,
      keys: async () => {
        if (process.env.SYNC_TEST_DISCOVERY === 'offline') throw new Error('mailbox directory offline')
        return process.env.SYNC_TEST_DISCOVERY === 'retired' ? ['mailbox-b'] : ['mailbox-a', 'mailbox-b']
      },
    },
    read({ partitionKey, state, commit }) {
      return Effect.gen(function* () {
        if (partitionKey === 'mailbox-b') return yield* Effect.fail(new Error('mailbox offline'))
        const page = (state?.page ?? 0) + 1
        const id = partitionKey + ':' + page
        yield* commit(rawRows([{ id }], (row) => row.id), { id, state: { page } })
      })
    },
  }),
  Sync.defineStream({
    id: 'fixture.legacy', destination: messages,
    read: () => Effect.fail(new Error('legacy stream was selected')),
  }),
] })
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
}
