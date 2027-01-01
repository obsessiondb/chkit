import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  createLiveExecutor,
  createStatelessLiveExecutor,
  getLiveEnv,
} from '@chkit/clickhouse/e2e-testkit'
import type { ClickHouseExecutor } from '@chkit/clickhouse'

import { analyzeAndChunk } from '../analyze.js'
import { buildChunkExecutionSql, buildWhereClauseFromChunk } from '../sql.js'
import type { ChunkPlan, PlannerQuery } from '../types.js'

import { TABLE_PREFIX } from './constants.js'

let executor: ClickHouseExecutor
let plannerExecutor: ClickHouseExecutor
let plannerQuery: PlannerQuery
let db: string

beforeAll(() => {
  const env = getLiveEnv()
  executor = createLiveExecutor(env)
  db = env.clickhouseDatabase

  // The planner sends parallel queries, which a session-bound executor rejects.
  plannerExecutor = createStatelessLiveExecutor(env)

  plannerQuery = async <T>(sql: string, settings?: Record<string, string | number | boolean | undefined>): Promise<T[]> => {
    return plannerExecutor.query<T>(sql, settings)
  }
})

afterAll(async () => {
  await plannerExecutor?.close()
  await executor?.close()
})

async function requireSeededTable(table: string): Promise<number> {
  const [result] = await executor.query<{ cnt: string }>(
    `SELECT count() AS cnt FROM ${db}.${table} SETTINGS select_sequential_consistency = 1`,
  )
  const count = Number(result?.cnt ?? 0)
  if (count === 0) {
    throw new Error(
      `Table ${db}.${table} is empty. The package's test script seeds it first:\n` +
      `  bun run src/chunking/e2e/seed-datasets.script.ts`,
    )
  }
  return count
}

async function getPartitionUncompressedBytes(table: string): Promise<number> {
  const rows = await executor.query<{ total: string }>(`
    SELECT toString(sum(data_uncompressed_bytes)) AS total
    FROM system.parts
    WHERE database = '${db}' AND table = '${table}' AND active = 1
    SETTINGS select_sequential_consistency = 1
  `)
  return Number(rows[0]?.total ?? 0)
}

async function chunkPlan(table: string, targetChunkBytes: number): Promise<ChunkPlan> {
  return analyzeAndChunk({
    database: db,
    table,
    targetChunkBytes,
    query: plannerQuery,
    querySettings: { enable_parallel_replicas: 0 },
  })
}

function buildSql(plan: ChunkPlan, chunk: Chunk): string {
  return buildChunkExecutionSql({
    planId: plan.planId,
    chunk,
    target: `${plan.table.database}.${plan.table.table}`,
    sourceTarget: `${plan.table.database}.${plan.table.table}`,
    table: plan.table,
  })
}

describe('e2e: skewed power law', () => {
  const table = `${TABLE_PREFIX}_skewed_power_law`
  let plan: ChunkPlan
  let totalRows: number

  beforeAll(async () => {
    totalRows = await requireSeededTable(table)
    const uncompressedBytes = await getPartitionUncompressedBytes(table)

    // About 2 chunks: enough to exercise hot-key splitting without many exact boundary probes.
    const targetChunkBytes = Math.floor(uncompressedBytes / 2)
    plan = await chunkPlan(table, targetChunkBytes)
  }, 60_000)

  test('produces multiple chunks', () => {
    expect(plan.chunks.length).toBeGreaterThan(1)
  })

  test('detects mega-corp as a focused (hot) key', () => {
    const focused = plan.chunks.filter(
      (c) => c.analysis.focusedValue?.value === 'mega-corp',
    )
    expect(focused.length).toBeGreaterThan(0)
  })

  test('mega-corp chunks are split on the secondary dimension (seq)', () => {
    const megaCorpChunks = plan.chunks.filter(
      (c) => c.analysis.focusedValue?.value === 'mega-corp',
    )
    expect(megaCorpChunks.length).toBeGreaterThan(1)

    for (const chunk of megaCorpChunks) {
      const dims = new Set(chunk.ranges.map((r) => r.dimensionIndex))
      expect(dims.has(0)).toBe(true)
      expect(dims.has(1)).toBe(true)
    }
  })

  test('mega-corp chunk boundaries on dim 1 are contiguous', () => {
    const megaCorpChunks = plan.chunks
      .filter((c) => c.analysis.focusedValue?.value === 'mega-corp')
      .sort((a, b) => {
        const aFrom = a.ranges.find((r) => r.dimensionIndex === 1)?.from ?? ''
        const bFrom = b.ranges.find((r) => r.dimensionIndex === 1)?.from ?? ''
        return String(aFrom).localeCompare(String(bFrom))
      })

    for (let i = 1; i < megaCorpChunks.length; i++) {
      const prev = megaCorpChunks[i - 1]?.ranges.find((r) => r.dimensionIndex === 1)
      const curr = megaCorpChunks[i]?.ranges.find((r) => r.dimensionIndex === 1)
      if (prev?.to !== undefined && curr?.from !== undefined) {
        expect(prev.to).toBe(curr.from)
      }
    }
  })

  test('estimated row sum is within 20% of actual count', () => {
    const estimatedTotal = plan.chunks.reduce((sum, c) => sum + c.estimate.rows, 0)
    const ratio = estimatedTotal / totalRows
    expect(ratio).toBeGreaterThanOrEqual(0.8)
    expect(ratio).toBeLessThanOrEqual(1.2)
  })

  test('no chunk exceeds 2x the target size', () => {
    for (const chunk of plan.chunks) {
      expect(chunk.estimate.bytesUncompressed).toBeLessThan(plan.targetChunkBytes * 2)
    }
  })

  test('every chunk produces valid execution SQL', () => {
    for (const chunk of plan.chunks) {
      const sql = buildSql(plan, chunk)
      expect(sql).toContain('INSERT INTO')
      expect(sql).toContain('_partition_id')
      if (chunk.analysis.focusedValue?.value === 'mega-corp') {
        expect(sql).toContain('tenant_id >=')
        expect(sql).toContain('seq >=')
      }
    }
  })

  test('executing all chunk queries returns the full row count', async () => {
    let totalCounted = 0
    for (const chunk of plan.chunks) {
      const where = buildWhereClauseFromChunk(chunk, plan.table)
      const countSql = `SELECT count() AS cnt FROM ${db}.${table} WHERE ${where} SETTINGS select_sequential_consistency = 1`
      const [row] = await executor.query<{ cnt: string }>(countSql)
      totalCounted += Number(row?.cnt ?? 0)
    }

    expect(totalCounted).toBe(totalRows)
  }, 60_000)
})

describe('e2e: multiple hot keys', () => {
  const table = `${TABLE_PREFIX}_multiple_hot_keys`
  const hotTenants = ['alpha-corp', 'beta-corp', 'gamma-corp']
  let plan: ChunkPlan
  let totalRows: number

  beforeAll(async () => {
    totalRows = await requireSeededTable(table)
    const uncompressedBytes = await getPartitionUncompressedBytes(table)

    // About 6 chunks: each hot tenant still needs splitting, and setup stays within Bun's hook timeout.
    const targetChunkBytes = Math.floor(uncompressedBytes / 6)
    plan = await chunkPlan(table, targetChunkBytes)
  }, 60_000)

  test('produces multiple chunks', () => {
    expect(plan.chunks.length).toBeGreaterThan(3)
  })

  test('detects all three hot tenants as focused values', () => {
    const focusedValues = new Set(
      plan.chunks
        .map((c) => c.analysis.focusedValue?.value)
        .filter(Boolean),
    )
    for (const tenant of hotTenants) {
      expect(focusedValues.has(tenant)).toBe(true)
    }
  })

  test('each hot tenant has chunks with ranges on both dimensions', () => {
    for (const tenant of hotTenants) {
      const tenantChunks = plan.chunks.filter(
        (c) => c.analysis.focusedValue?.value === tenant,
      )
      expect(tenantChunks.length).toBeGreaterThanOrEqual(1)

      for (const chunk of tenantChunks) {
        const dims = new Set(chunk.ranges.map((r) => r.dimensionIndex))
        expect(dims.has(0)).toBe(true)
        expect(dims.has(1)).toBe(true)
      }
    }
  })

  test('keeps non-focused chunks for the remaining tenant ranges', () => {
    expect(plan.chunks.some((chunk) => chunk.analysis.focusedValue === undefined)).toBe(true)
  })

  test('hot-tenant chunks stay below the target size', () => {
    for (const chunk of plan.chunks.filter((candidate) => candidate.analysis.focusedValue !== undefined)) {
      expect(chunk.estimate.bytesUncompressed).toBeLessThanOrEqual(plan.targetChunkBytes)
    }
  })

  test('executing all chunk queries returns the full row count', async () => {
    let totalCounted = 0
    for (const chunk of plan.chunks) {
      const where = buildWhereClauseFromChunk(chunk, plan.table)
      const countSql = `SELECT count() AS cnt FROM ${db}.${table} WHERE ${where} SETTINGS select_sequential_consistency = 1`
      const [row] = await executor.query<{ cnt: string }>(countSql)
      totalCounted += Number(row?.cnt ?? 0)
    }

    expect(totalCounted).toBe(totalRows)
  }, 60_000)
})
