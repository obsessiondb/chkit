import { describe, expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { evaluateBackfillCheck } from './check.js'
import { backfillPaths, computeBackfillStateDir, writeJson } from './state.js'
import type { BackfillRunState, BackfillSubmissionState } from './types.js'

const PLAN_ID = '0123456789abcdef'
const TARGET = 'app.events'
const config = { metaDir: './chkit/meta' }

describe('evaluateBackfillCheck', () => {
  test('fails on a saved plan with no local run', async () => {
    const { configPath } = await setupPlan()

    const result = await evaluateBackfillCheck({ configPath, config, failCheckOnRequiredPendingBackfill: true })

    expect(result.ok).toBe(false)
    expect(result.findings.map((finding) => finding.code)).toEqual(['backfill_required_pending'])
    expect(result.metadata).toEqual({ requiredCount: 1, activeRuns: 0, failedRuns: 0, submittedCount: 0, unconfirmedPlanIds: [] })
  })

  test('fails on a plan submitted to the console and never confirmed, unless the policy is relaxed', async () => {
    const { configPath, stateDir } = await setupPlan()
    await writeSubmission(stateDir)

    const strict = await evaluateBackfillCheck({ configPath, config, failCheckOnRequiredPendingBackfill: true })
    const relaxed = await evaluateBackfillCheck({ configPath, config, failCheckOnRequiredPendingBackfill: false })

    expect(strict.ok).toBe(false)
    expect(strict.findings).toEqual([
      {
        code: 'backfill_submitted_unverified',
        message:
          `Backfill plans submitted to the ObsessionDB console and never confirmed: 1 (${PLAN_ID}). ` +
          'chkit no longer uses the console, so it cannot tell whether their jobs finished. ' +
          `For a job that finished, set "status": "completed" in its marker under ${join(stateDir, 'submissions')}; ` +
          'otherwise make sure the job has stopped, check the target and run the plan with chkit plugin backfill run --plan-id <id>: ' +
          "rows the job already wrote can be written again unless the table's deduplication drops them " +
          '(a cutover copy skips the keys already copied), ' +
          'and a plan created by submit is not checked against the server it was made for.',
        severity: 'error',
        metadata: { unconfirmedCount: 1 },
      },
    ])
    expect(strict.metadata).toEqual({ requiredCount: 0, activeRuns: 0, failedRuns: 0, submittedCount: 1, unconfirmedPlanIds: [PLAN_ID] })
    expect(relaxed.ok).toBe(true)
    expect(relaxed.findings.map((finding) => [finding.code, finding.severity])).toEqual([
      ['backfill_submitted_unverified', 'warn'],
      ['backfill_policy_relaxed', 'warn'],
    ])
  })

  test('names every unconfirmed plan in plan id order', async () => {
    const { configPath, stateDir } = await setupPlan()
    const other = '00000000000000aa'
    await writeJson(backfillPaths(stateDir, other).planPath, {})
    await writeSubmission(stateDir)
    await writeSubmission(stateDir, {}, other)

    const result = await evaluateBackfillCheck({ configPath, config, failCheckOnRequiredPendingBackfill: true })

    expect(result.findings).toHaveLength(1)
    expect(result.findings[0]?.message).toStartWith(
      `Backfill plans submitted to the ObsessionDB console and never confirmed: 2 (${other}, ${PLAN_ID}). `,
    )
    expect(result.findings[0]?.metadata).toEqual({ unconfirmedCount: 2 })
    expect(result.metadata).toMatchObject({ submittedCount: 2, unconfirmedPlanIds: [other, PLAN_ID] })
  })

  test('passes a confirmed submitted plan', async () => {
    const { configPath, stateDir } = await setupPlan()
    await writeSubmission(stateDir, { status: 'completed', confirmedAt: '2026-01-01T01:00:00.000Z' })

    const result = await evaluateBackfillCheck({ configPath, config, failCheckOnRequiredPendingBackfill: true })

    expect(result.ok).toBe(true)
    expect(result.findings).toEqual([])
    expect(result.metadata).toEqual({ requiredCount: 0, activeRuns: 0, failedRuns: 0, submittedCount: 1, unconfirmedPlanIds: [] })
  })

  test('still fails on an unsubmitted plan next to a submitted one', async () => {
    const { configPath, stateDir } = await setupPlan()
    await writeJson(backfillPaths(stateDir, 'fedcba9876543210').planPath, {})
    await writeSubmission(stateDir)

    const result = await evaluateBackfillCheck({ configPath, config, failCheckOnRequiredPendingBackfill: true })

    expect(result.ok).toBe(false)
    expect(result.findings.map((finding) => [finding.code, finding.severity])).toEqual([
      ['backfill_required_pending', 'error'],
      ['backfill_submitted_unverified', 'error'],
    ])
    expect(result.metadata).toMatchObject({ requiredCount: 1, submittedCount: 1, unconfirmedPlanIds: [PLAN_ID] })
  })

  test('judges a submitted plan by its local run once one exists', async () => {
    const { configPath, stateDir } = await setupPlan()
    await writeSubmission(stateDir)
    await writeRun(stateDir, 'failed')

    const failed = await evaluateBackfillCheck({ configPath, config, failCheckOnRequiredPendingBackfill: true })
    expect(failed.ok).toBe(false)
    expect(failed.metadata).toEqual({ requiredCount: 1, activeRuns: 0, failedRuns: 1, submittedCount: 0, unconfirmedPlanIds: [] })

    await writeRun(stateDir, 'completed')
    const completed = await evaluateBackfillCheck({ configPath, config, failCheckOnRequiredPendingBackfill: true })
    expect(completed.ok).toBe(true)
    expect(completed.findings).toEqual([])
    expect(completed.metadata).toEqual({ requiredCount: 0, activeRuns: 0, failedRuns: 0, submittedCount: 0, unconfirmedPlanIds: [] })
  })
})

async function writeSubmission(
  stateDir: string,
  confirmed: Partial<BackfillSubmissionState> = {},
  planId = PLAN_ID,
): Promise<void> {
  const submission: BackfillSubmissionState = {
    planId,
    target: TARGET,
    jobId: 'job-123',
    submittedAt: '2026-01-01T00:00:00.000Z',
    ...confirmed,
  }
  await writeJson(backfillPaths(stateDir, planId).submissionPath, submission)
}

async function setupPlan(stateDirOption?: string): Promise<{ configPath: string; stateDir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'chkit-backfill-check-'))
  const configPath = join(dir, 'clickhouse.config.ts')
  const stateDir = computeBackfillStateDir(config, configPath, stateDirOption)
  await writeJson(backfillPaths(stateDir, PLAN_ID).planPath, {})
  return { configPath, stateDir }
}

async function writeRun(stateDir: string, status: BackfillRunState['status']): Promise<void> {
  const run: BackfillRunState = {
    planId: PLAN_ID,
    target: TARGET,
    status,
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    progress: {},
  }
  await writeJson(backfillPaths(stateDir, PLAN_ID).runPath, run)
}
