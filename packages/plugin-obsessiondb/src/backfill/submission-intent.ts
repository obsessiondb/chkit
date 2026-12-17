import type { ResolvedChxConfig } from '@chkit/core'
import {
	clearSubmissionIntent,
	readPlanSubmission,
	readSubmissionIntent,
	recordBackfillSubmission,
	submissionIntentPath,
} from '@chkit/plugin-backfill/sdk'
import { ORPCError } from '@orpc/client'

import { isSessionExpiredError } from '../api-request.js'
import { ServiceNotFoundError } from '../service/not-found.js'
import type { JobsClient } from './client.js'

/** The API refused the send with a 4xx, so it created no job. A 408 or 499 can follow a created job. */
export function isRejectedSend(error: unknown): boolean {
	if (isSessionExpiredError(error) || error instanceof ServiceNotFoundError) return true
	return error instanceof ORPCError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 499
}

/** Recover a possibly accepted send while holding the plan's lock. */
export async function reconcileSubmissionIntent(
	input: {
		planId: string
		configPath: string
		config: Pick<ResolvedChxConfig, 'metaDir'>
		stateDir?: string
	},
	{ jobs }: { jobs: JobsClient },
): Promise<void> {
	const { planId } = input
	const intent = await readSubmissionIntent(input).catch((error: unknown) => {
		const path = submissionIntentPath(input)
		throw new Error(
			`The submission record ${path} of plan ${planId} cannot be read. Nothing was submitted. ` +
				`Delete ${path} and re-run only once you are sure the interrupted submit ended without creating a job for plan ${planId}.`,
			{ cause: error },
		)
	})
	if (!intent) return
	const saved = await readPlanSubmission(input)
	const { submissionId, startedAt, serviceSlug } = intent
	if (saved?.submission?.submissionId === submissionId) {
		await clearSubmissionIntent(input)
		return
	}

	const { jobs: listed } = await jobs.list({ serviceSlug })
	const match = listed.find(
		(job) => job.metadata?.planId === planId && job.metadata.submissionId === submissionId,
	)
	if (!match) {
		throw new Error(
			`An earlier submit of plan ${planId} (started ${startedAt}) may have created a job on service ${serviceSlug}, ` +
				'and its job list shows none from that submit. Nothing was submitted. A request that timed out can still create its job later, ' +
				'and a re-run follows it once it is listed. Delete ' +
				`${submissionIntentPath(input)} and re-run only once you are sure that submit ended without creating a job for plan ${planId}.`,
		)
	}
	if (!saved) return
	await recordBackfillSubmission({ ...input, plan: saved.plan, jobId: match.id, submissionId })
	await clearSubmissionIntent(input)
}
