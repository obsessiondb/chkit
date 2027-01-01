import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  createLiveExecutor,
  createPrefix,
  createStatelessLiveExecutor,
  getLiveEnv,
  pollUntil,
  quoteIdent,
  type LiveEnv,
} from '@chkit/clickhouse/e2e-testkit'
import type { ClickHouseExecutor } from '@chkit/clickhouse'

import { CHECKPOINT_VERSION, executeBackfill, type BackfillProgress, type BackfillResult } from './async-backfill.js'
import { analyzeAndChunk } from './chunking/analyze.js'
import { buildChunkExecutionSql } from './chunking/sql.js'
import type { ChunkPlan, PlannerQuery } from './chunking/types.js'
import {
  resolveReplicaVisibility,
  syncReplicaUnlessDenied,
  type ReplicaVisibility,
} from './mv-replay-visibility.js'

const SOURCE_ROWS = 2000
const BUCKETS = 4
// A new plan id is a new query id: under the same one, polling would read the finished empty INSERT again.
const MAX_EMPTY_CHUNK_REPLAYS = 3

let ddl: ClickHouseExecutor
// The execute loop sends parallel queries, which a session-bound executor rejects.
let runExecutor: ClickHouseExecutor
let plannerQuery: PlannerQuery
let liveEnv: LiveEnv
let db: string
let replicaVisibility: ReplicaVisibility = { kind: 'single-node', samples: 1 }
let syncReplicaDenied = false
let sourceTable: string
let targetTable: string
let sourceFqn: string
let targetFqn: string
let plan: ChunkPlan

function tableDdl(fqn: string): string {
  return `
    CREATE TABLE IF NOT EXISTS ${fqn} (
      id UInt64,
      bucket UInt8,
      payload String
    ) ENGINE = MergeTree()
    PARTITION BY bucket
    ORDER BY id
  `
}

async function countRows(fqn: string): Promise<number> {
  // On ObsessionDB a parallel-replicas follower without the partition would make count() too low.
  const [row] = await ddl.query<{ cnt: string }>(
    `SELECT count() AS cnt FROM ${fqn} SETTINGS select_sequential_consistency = 1, enable_parallel_replicas = 0`,
  )
  return Number(row?.cnt ?? 0)
}

async function readTargetRows(): Promise<number> {
  if (replicaVisibility.kind !== 'single-node' && !syncReplicaDenied) {
    const sync = await syncReplicaUnlessDenied(() =>
      ddl.command(
        `SYSTEM SYNC REPLICA ${quoteIdent(db)}.${quoteIdent(targetTable)} LIGHTWEIGHT`,
      ),
    )
    if (sync === 'denied') syncReplicaDenied = true
  }
  return countRows(targetFqn)
}

async function truncateTarget(): Promise<void> {
  await ddl.command(`TRUNCATE TABLE ${targetFqn}`)
  const remaining = await pollUntil(readTargetRows, (rows) => rows === 0)
  expect(remaining).toBe(0)
}

// A chunk can land on a replica that has not attached a partition, and finishes there with 0 written rows.
// select_sequential_consistency does not help: these parts were never quorum commits.
async function waitUntilSourceVisible(): Promise<void> {
  let readySamples = 0
  const ready = await pollUntil(async () => {
    const session = createLiveExecutor(liveEnv)
    try {
      if (replicaVisibility.kind !== 'single-node' && !syncReplicaDenied) {
        const sync = await syncReplicaUnlessDenied(() =>
          session.command(
            `SYSTEM SYNC REPLICA ${quoteIdent(db)}.${quoteIdent(sourceTable)} LIGHTWEIGHT`,
          ),
        )
        if (sync === 'denied') syncReplicaDenied = true
      }
      const [countRow] = await session.query<{ cnt: string }>(
        `SELECT toString(count()) AS cnt FROM ${sourceFqn} SETTINGS select_sequential_consistency = 1, enable_parallel_replicas = 0`,
      )
      const [partsRow] = await session.query<{ partitions: string; rows: string }>(`
        SELECT toString(uniqExact(partition_id)) AS partitions, toString(sum(rows)) AS rows
        FROM system.parts
        WHERE database = '${db}' AND table = '${sourceTable}' AND active = 1
        SETTINGS select_sequential_consistency = 1
      `)
      const fullSource = Number(countRow?.cnt ?? 0) === SOURCE_ROWS
        && Number(partsRow?.partitions ?? 0) === BUCKETS
        && Number(partsRow?.rows ?? 0) === SOURCE_ROWS
      if (fullSource) readySamples += 1
      return readySamples
    } finally {
      await session.close()
    }
  }, (samples) => samples >= replicaVisibility.samples, { timeoutMs: 45_000, intervalMs: 250 })
  expect(ready, `replicas that can see all ${SOURCE_ROWS} source rows across ${BUCKETS} partitions (${replicaVisibility.kind})`).toBeGreaterThanOrEqual(replicaVisibility.samples)
}

function sqlForChunk(chunkId: string, planId = plan.planId): string {
  const chunk = plan.chunks.find((candidate) => candidate.id === chunkId)
  if (!chunk) throw new Error(`Chunk ${chunkId} is not part of the plan`)
  // A stale follower can answer a partition with an empty scan while the INSERT still reports finished.
  return `${buildChunkExecutionSql({
    planId,
    chunk,
    target: targetFqn,
    sourceTarget: sourceFqn,
    table: plan.table,
  })}, select_sequential_consistency = 1, enable_parallel_replicas = 0`
}

function emptyChunkIds(result: BackfillResult): string[] {
  return Object.entries(result.progress)
    .filter(([, chunk]) => chunk.status === 'done' && chunk.writtenRows === 0)
    .map(([id]) => id)
}

function writtenRowsByChunk(result: BackfillResult): Record<string, number | undefined> {
  return Object.fromEntries(
    Object.entries(result.progress).map(([id, chunk]) => [id, chunk.writtenRows]),
  )
}

async function settledTargetRows(): Promise<number> {
  return pollUntil(readTargetRows, (rows) => rows === SOURCE_ROWS, { timeoutMs: 45_000 })
}

beforeAll(async () => {
  liveEnv = getLiveEnv()
  db = liveEnv.clickhouseDatabase
  ddl = createLiveExecutor(liveEnv)
  runExecutor = createStatelessLiveExecutor(liveEnv)
  plannerQuery = async <T>(
    sql: string,
    settings?: Record<string, string | number | boolean | undefined>,
  ): Promise<T[]> => runExecutor.query<T>(sql, settings)

  const prefix = createPrefix('backfill_exec')
  sourceTable = `${prefix}source`
  targetTable = `${prefix}target`
  sourceFqn = `${db}.${sourceTable}`
  targetFqn = `${db}.${targetTable}`

  await ddl.command(tableDdl(sourceFqn))
  await ddl.command(tableDdl(targetFqn))

  const [engineRow] = await ddl.query<{ engine: string }>(
    `SELECT engine FROM system.tables WHERE database = '${db}' AND name = '${sourceTable}'`,
  )
  replicaVisibility = await resolveReplicaVisibility(engineRow?.engine, async () => {
    const [replicaRow] = await ddl.query<{ active: string }>(
      `SELECT toString(active_replicas) AS active
       FROM system.replicas
       WHERE database = '${db}' AND table = '${sourceTable}'`,
    )
    return Number(replicaRow?.active ?? 0)
  })

  const rows = Array.from({ length: SOURCE_ROWS }, (_, i) => ({
    id: i,
    bucket: i % BUCKETS,
    payload: 'x'.repeat(256),
  }))
  await ddl.insert({ table: sourceFqn, values: rows })

  // A plan made from a partial parts list would copy only some of the partitions.
  await waitUntilSourceVisible()

  plan = await pollUntil(async () => {
    const [bytesRow] = await ddl.query<{ total: string }>(`
      SELECT toString(sum(data_uncompressed_bytes)) AS total
      FROM system.parts
      WHERE database = '${db}' AND table = '${sourceTable}' AND active = 1
      SETTINGS select_sequential_consistency = 1
    `)
    const uncompressedBytes = Number(bytesRow?.total ?? 0)
    const targetChunkBytes = Math.max(1, Math.floor(uncompressedBytes / BUCKETS))
    return analyzeAndChunk({
      database: db,
      table: sourceTable,
      targetChunkBytes,
      query: plannerQuery,
      querySettings: { enable_parallel_replicas: 0 },
    })
  }, (candidate) => candidate.partitions.length === BUCKETS && candidate.totalRows === SOURCE_ROWS, {
    timeoutMs: 45_000,
    intervalMs: 1000,
  })
}, 180_000)

afterAll(async () => {
  if (sourceFqn) await ddl.command(`DROP TABLE IF EXISTS ${sourceFqn}`)
  if (targetFqn) await ddl.command(`DROP TABLE IF EXISTS ${targetFqn}`)
  await runExecutor?.close()
  await ddl?.close()
}, 60_000)

describe('e2e: executeBackfill against a live cluster', () => {
  test('produces a multi-chunk plan to exercise the loop', () => {
    expect(plan.chunks.length).toBeGreaterThan(1)
    expect(plan.partitions.length, `planned rows=${plan.totalRows}`).toBe(BUCKETS)
    expect(plan.totalRows).toBe(SOURCE_ROWS)
  })

  test('full backfill copies every source row into the target', async () => {
    await truncateTarget()
    await waitUntilSourceVisible()

    const runChunks = (planId: string, chunkIds: string[]) => executeBackfill({
      executor: runExecutor,
      planId,
      chunks: chunkIds.map((id) => ({ id })),
      buildQuery: ({ id }) => sqlForChunk(id, planId),
      concurrency: 3,
      pollIntervalMs: 250,
    })

    const initial = await runChunks(`${plan.planId}-full`, plan.chunks.map((chunk) => chunk.id))
    expect(initial.total).toBe(plan.chunks.length)
    expect(initial.failed).toBe(0)
    expect(initial.completed).toBe(plan.chunks.length)

    const writtenAttempts = [writtenRowsByChunk(initial)]
    let missing = emptyChunkIds(initial)
    for (let attempt = 1; missing.length > 0 && attempt <= MAX_EMPTY_CHUNK_REPLAYS; attempt++) {
      await waitUntilSourceVisible()
      const retry = await runChunks(`${plan.planId}-full-r${attempt}`, missing)
      expect(retry.failed).toBe(0)
      expect(retry.completed).toBe(missing.length)
      writtenAttempts.push(writtenRowsByChunk(retry))
      missing = emptyChunkIds(retry)
    }

    expect(await countRows(sourceFqn)).toBe(SOURCE_ROWS)
    const targetRows = await settledTargetRows()
    expect(
      targetRows,
      `rows written per chunk attempt: ${JSON.stringify(writtenAttempts)} (${replicaVisibility.kind}, syncDenied=${syncReplicaDenied}, emptyChunks=${missing.join(',') || 'none'})`,
    ).toBe(SOURCE_ROWS)
  }, 240_000)

  test('resume skips already-completed chunks without re-inserting them', async () => {
    await truncateTarget()
    await waitUntilSourceVisible()

    const firstChunkId = plan.chunks[0]?.id
    if (!firstChunkId) throw new Error('plan produced no chunks')
    await ddl.command(sqlForChunk(firstChunkId))
    const seeded = await pollUntil(readTargetRows, (rows) => rows > 0)
    expect(seeded).toBeGreaterThan(0)

    const resumeFrom: BackfillProgress = { [firstChunkId]: { status: 'done' } }

    const result = await executeBackfill({
      executor: runExecutor,
      planId: `${plan.planId}-resume`,
      chunks: plan.chunks,
      buildQuery: ({ id }) => sqlForChunk(id),
      concurrency: 3,
      pollIntervalMs: 250,
      resumeFrom,
      checkpointVersion: CHECKPOINT_VERSION,
    })

    expect(result.failed).toBe(0)
    expect(result.completed).toBe(plan.chunks.length)
    const targetRows = await settledTargetRows()
    expect(targetRows).toBe(SOURCE_ROWS)
  }, 240_000)

  test('replayFailed re-runs a failed chunk and restores the full row count', async () => {
    await truncateTarget()
    await waitUntilSourceVisible()

    const chunkIds = plan.chunks.map((chunk) => chunk.id)
    const failedId = chunkIds[0]
    if (!failedId) throw new Error('plan produced no chunks')
    const succeededIds = chunkIds.slice(1)
    expect(succeededIds.length).toBeGreaterThan(0)

    for (const id of succeededIds) {
      await ddl.command(sqlForChunk(id))
    }
    const partial = await pollUntil(
      readTargetRows,
      (rows) => rows > 0 && rows < SOURCE_ROWS,
    )
    expect(partial).toBeGreaterThan(0)
    expect(partial).toBeLessThan(SOURCE_ROWS)

    const resumeFrom: BackfillProgress = {
      [failedId]: { status: 'failed', error: 'simulated failure' },
      ...Object.fromEntries(
        succeededIds.map((id) => [id, { status: 'done' as const }]),
      ),
    }

    const replay = (acceptUnknown: boolean) => executeBackfill({
      executor: runExecutor,
      planId: `${plan.planId}-replay`,
      chunks: plan.chunks,
      buildQuery: ({ id }) => sqlForChunk(id),
      concurrency: 3,
      pollIntervalMs: 250,
      outcomeRecheckIntervalMs: 50,
      resumeFrom,
      replayFailed: true,
      acceptUnknown,
    })

    await expect(replay(false)).rejects.toThrow(
      `the outcome of the last attempt is unknown for chunk ${failedId} (query_id backfill-${plan.planId}-replay-${failedId}): it is not running on any replica and system.query_log has no outcome for it.`,
    )
    expect(await readTargetRows()).toBe(partial)

    const result = await replay(true)

    expect(result.failed).toBe(0)
    expect(result.completed).toBe(plan.chunks.length)
    const targetRows = await settledTargetRows()
    expect(targetRows).toBe(SOURCE_ROWS)
  }, 240_000)

  // The replay's query id must differ: polling would otherwise read the failed attempt's row.
  test('a replay started right after a chunk failed ends done', async () => {
    await truncateTarget()
    await waitUntilSourceVisible()

    const chunkIds = plan.chunks.map((chunk) => chunk.id)
    const failedId = chunkIds[0]
    if (!failedId) throw new Error('plan produced no chunks')
    const succeededIds = chunkIds.slice(1)
    for (const id of succeededIds) {
      await ddl.command(sqlForChunk(id))
    }

    const planId = `${plan.planId}-quick-replay`
    const firstId = `backfill-${planId}-${failedId}`
    // ExceptionWhileProcessing is also the row a KILL QUERY leaves.
    const firstRun: BackfillProgress[] = []
    await expect(
      executeBackfill({
        executor: runExecutor,
        planId,
        chunks: [{ id: failedId }],
        buildQuery: () => 'SELECT throwIf(number = 3, \'chunk failed\') FROM numbers(10) SETTINGS max_block_size = 1',
        pollIntervalMs: 100,
        onProgress: (progress) => { firstRun.push(progress) },
      }),
    ).rejects.toThrow()
    const logged = await pollUntil(
      () => runExecutor.queryStatus(firstId),
      (status) => status.status === 'failed',
    )
    expect(logged.status).toBe('failed')

    const resumeFrom: BackfillProgress = {
      ...firstRun.at(-1),
      ...Object.fromEntries(succeededIds.map((id) => [id, { status: 'done' as const }])),
    }
    expect(resumeFrom[failedId]).toEqual({ status: 'pending', queryId: firstId, singleSend: true })
    const replay = await executeBackfill({
      executor: runExecutor,
      planId,
      chunks: plan.chunks,
      buildQuery: ({ id }) => sqlForChunk(id),
      pollIntervalMs: 100,
      resumeFrom,
      checkpointVersion: CHECKPOINT_VERSION,
      replayFailed: true,
    })

    expect(replay.progress[failedId]?.status).toBe('done')
    expect(replay.progress[failedId]?.queryId).not.toBe(firstId)
    expect(replay.failed).toBe(0)
    expect(await settledTargetRows()).toBe(SOURCE_ROWS)
  }, 240_000)

  test('a resume right after a replay committed records it done without running it again', async () => {
    await truncateTarget()
    await waitUntilSourceVisible()

    const chunkIds = plan.chunks.map((chunk) => chunk.id)
    const replayedId = chunkIds[0]
    if (!replayedId) throw new Error('plan produced no chunks')
    const succeededIds = chunkIds.slice(1)
    for (const id of succeededIds) {
      await ddl.command(sqlForChunk(id))
    }

    const planId = `${plan.planId}-committed-replay`
    const replayId = `backfill-${planId}-${replayedId}-committed`
    await runExecutor.submit(sqlForChunk(replayedId), replayId)

    const submits: string[] = []
    const resumed = await executeBackfill({
      executor: {
        ...runExecutor,
        submit: async (sql, id) => {
          submits.push(id ?? sql)
          return runExecutor.submit(sql, id)
        },
      },
      planId,
      chunks: plan.chunks,
      buildQuery: ({ id }) => sqlForChunk(id),
      pollIntervalMs: 100,
      resumeFrom: {
        [replayedId]: { status: 'pending', queryId: replayId, submittedAt: new Date(Date.now() - 60 * 60_000).toISOString() },
        ...Object.fromEntries(succeededIds.map((id) => [id, { status: 'done' as const }])),
      },
    })

    expect(submits).toEqual([])
    expect(resumed.progress[replayedId]).toMatchObject({ status: 'done', queryId: replayId })
    expect(await settledTargetRows()).toBe(SOURCE_ROWS)
  }, 240_000)

  test('a resume stops on a recorded attempt query_log has no row of, and --accept-unknown replays it', async () => {
    await truncateTarget()
    await waitUntilSourceVisible()

    const chunkIds = plan.chunks.map((chunk) => chunk.id)
    const recordedId = chunkIds[0]
    if (!recordedId) throw new Error('plan produced no chunks')
    const succeededIds = chunkIds.slice(1)
    for (const id of succeededIds) {
      await ddl.command(sqlForChunk(id))
    }

    const planId = `${plan.planId}-unlogged`
    const attemptId = `backfill-${planId}-${recordedId}-unlogged`
    await runExecutor.submit('SELECT 1 SETTINGS log_queries = 0', attemptId)

    const submits: string[] = []
    const resume = (acceptUnknown: boolean) => executeBackfill({
      executor: {
        ...runExecutor,
        submit: async (sql, id) => {
          submits.push(id ?? sql)
          return runExecutor.submit(sql, id)
        },
      },
      planId,
      chunks: plan.chunks,
      buildQuery: ({ id }) => sqlForChunk(id),
      pollIntervalMs: 100,
      outcomeRecheckIntervalMs: 50,
      acceptUnknown,
      resumeFrom: {
        [recordedId]: { status: 'pending', queryId: attemptId, submittedAt: new Date(Date.now() - 60 * 60_000).toISOString() },
        ...Object.fromEntries(succeededIds.map((id) => [id, { status: 'done' as const }])),
      },
    })

    await expect(resume(false)).rejects.toThrow(
      `the outcome of the last attempt is unknown for chunk ${recordedId} (query_id ${attemptId}): it is not running on any replica and system.query_log has no outcome for it.`,
    )
    expect(submits).toEqual([])

    const accepted = await resume(true)

    expect(submits).toHaveLength(1)
    expect(submits[0]).not.toBe(attemptId)
    expect(accepted.progress[recordedId]).toMatchObject({ status: 'done', queryId: submits[0] })
    expect(await settledTargetRows()).toBe(SOURCE_ROWS)
  }, 240_000)

  test('a chunk that failed after writing rows is not replayed by --replay-failed', async () => {
    await truncateTarget()

    const chunkId = plan.chunks[0]?.id
    if (!chunkId) throw new Error('plan produced no chunks')
    const planId = `${plan.planId}-late-failure`
    const lateFailure = `INSERT INTO ${targetFqn} (id, bucket, payload) SELECT number, 0, 'x' FROM numbers(100000) WHERE throwIf(number = 50000, 'late block') = 0 SETTINGS max_block_size = 1000, max_insert_block_size = 1000, min_insert_block_size_rows = 1000, min_insert_block_size_bytes = 0, max_threads = 1, insert_deduplicate = 0`
    const saved: BackfillProgress[] = []
    await expect(
      executeBackfill({
        executor: runExecutor,
        planId,
        chunks: [{ id: chunkId }],
        buildQuery: () => lateFailure,
        pollIntervalMs: 100,
        onProgress: (progress) => { saved.push(progress) },
      }),
    ).rejects.toThrow('late block')
    const written = await pollUntil(readTargetRows, (rows) => rows > 0)
    expect(written).toBeGreaterThan(0)
    expect(written).toBeLessThan(100000)

    const submits: string[] = []
    await expect(
      executeBackfill({
        executor: { ...runExecutor, submit: async (sql, id) => { submits.push(id ?? sql); return runExecutor.submit(sql, id) } },
        planId,
        chunks: [{ id: chunkId }],
        buildQuery: () => lateFailure,
        pollIntervalMs: 100,
        resumeFrom: saved.at(-1),
        checkpointVersion: CHECKPOINT_VERSION,
        replayFailed: true,
      }),
    ).rejects.toThrow(`the outcome of the last attempt is unknown for chunk ${chunkId} (query_id backfill-${planId}-${chunkId}): it failed after writing`)
    expect(submits).toEqual([])
    expect(await readTargetRows()).toBe(written)
  }, 240_000)
})
