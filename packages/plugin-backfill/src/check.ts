import { join } from 'node:path'

import type { ResolvedChxConfig } from '@chkit/core'

import {
  computeBackfillStateDir,
  listPlanIds,
  readRun,
  readSubmission,
} from './state.js'
import type {
  BackfillPluginCheckResult,
} from './types.js'

export async function evaluateBackfillCheck(input: {
  configPath: string
  config: Pick<ResolvedChxConfig, 'metaDir'>
  stateDir?: string
  failCheckOnRequiredPendingBackfill: boolean
}): Promise<BackfillPluginCheckResult> {
  const stateDir = computeBackfillStateDir(input.config, input.configPath, input.stateDir)
  const plansDir = join(stateDir, 'plans')
  const runsDir = join(stateDir, 'runs')
  const submissionsDir = join(stateDir, 'submissions')

  const planIds = await listPlanIds(plansDir)
  if (planIds.length === 0) {
    return {
      plugin: 'backfill',
      evaluated: true,
      ok: true,
      findings: [],
      metadata: {
        requiredCount: 0,
        activeRuns: 0,
        failedRuns: 0,
        submittedCount: 0,
        unconfirmedPlanIds: [],
      },
    }
  }

  let requiredCount = 0
  let activeRuns = 0
  let failedRuns = 0
  let submittedCount = 0
  const unconfirmedPlanIds: string[] = []

  for (const planId of planIds) {
    const runPath = join(runsDir, `${planId}.json`)
    const run = await readRun(runPath)
    if (!run) {
      // A plan that an older release submitted to the ObsessionDB console has
      // no local run, so it is not pending here. A local run, if any, still wins.
      const submission = await readSubmission(join(submissionsDir, `${planId}.json`))
      if (!submission) requiredCount += 1
      else {
        submittedCount += 1
        if (submission.status !== 'completed') unconfirmedPlanIds.push(planId)
      }
      continue
    }

    if (run.status === 'running') activeRuns += 1
    if (run.status === 'failed') failedRuns += 1
    if (run.status !== 'completed') requiredCount += 1
  }

  const findings: BackfillPluginCheckResult['findings'] = []
  if (requiredCount > 0) {
    findings.push({
      code: 'backfill_required_pending',
      message: `Required backfills pending completion: ${requiredCount}`,
      severity: input.failCheckOnRequiredPendingBackfill ? 'error' : 'warn',
      metadata: {
        requiredCount,
      },
    })
  }

  if (unconfirmedPlanIds.length > 0) {
    findings.push({
      code: 'backfill_submitted_unverified',
      message:
        `Backfill plans submitted to the ObsessionDB console and never confirmed: ${unconfirmedPlanIds.length} (${unconfirmedPlanIds.join(', ')}). ` +
        'chkit no longer uses the console, so it cannot tell whether their jobs finished. ' +
        `For a job that finished, set "status": "completed" in its marker under ${submissionsDir}; ` +
        'otherwise make sure the job has stopped, check the target and run the plan with chkit plugin backfill run --plan-id <id>: ' +
        "rows the job already wrote can be written again unless the table's deduplication drops them " +
        '(a cutover copy skips the keys already copied), ' +
        'and a plan created by submit is not checked against the server it was made for.',
      severity: input.failCheckOnRequiredPendingBackfill ? 'error' : 'warn',
      metadata: {
        unconfirmedCount: unconfirmedPlanIds.length,
      },
    })
  }

  if (failedRuns > 0) {
    findings.push({
      code: 'backfill_chunk_failed_retry_exhausted',
      message: `Backfill runs failed after retry budget: ${failedRuns}`,
      severity: 'error',
      metadata: {
        failedRuns,
      },
    })
  }

  if (!input.failCheckOnRequiredPendingBackfill) {
    findings.push({
      code: 'backfill_policy_relaxed',
      message: 'Backfill check policy is relaxed: failCheckOnRequiredPendingBackfill=false.',
      severity: 'warn',
    })
  }

  const ok = findings.every((finding) => finding.severity !== 'error')
  return {
    plugin: 'backfill',
    evaluated: true,
    ok,
    findings,
    metadata: {
      requiredCount,
      activeRuns,
      failedRuns,
      submittedCount,
      unconfirmedPlanIds,
    },
  }
}
