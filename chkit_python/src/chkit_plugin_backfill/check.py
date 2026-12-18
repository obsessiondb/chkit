"""``on_check`` evaluation — port of ``packages/plugin-backfill/src/check.ts``."""

from __future__ import annotations

from pathlib import Path

from chkit.core import ChxResolvedConfig
from chkit.plugins import ChxCheckFinding, ChxOnCheckResult
from chkit_plugin_backfill.state import (
    compute_backfill_state_dir,
    list_plan_ids,
    read_run,
    read_submission,
)
from chkit_plugin_backfill.types import BackfillSubmissionState


def evaluate_backfill_check(
    *,
    config_path: str | Path,
    config: ChxResolvedConfig,
    state_dir: str | None = None,
    fail_check_on_required_pending_backfill: bool,
) -> ChxOnCheckResult:
    resolved_state_dir = compute_backfill_state_dir(config, config_path, state_dir)
    plans_dir = resolved_state_dir / "plans"
    runs_dir = resolved_state_dir / "runs"
    submissions_dir = resolved_state_dir / "submissions"

    plan_ids = list_plan_ids(plans_dir)
    if len(plan_ids) == 0:
        return ChxOnCheckResult(
            plugin="backfill",
            evaluated=True,
            ok=True,
            findings=[],
            metadata={
                "requiredCount": 0,
                "activeRuns": 0,
                "failedRuns": 0,
                "submittedCount": 0,
                "unconfirmedPlanIds": [],
            },
        )

    required_count = 0
    active_runs = 0
    failed_runs = 0
    submissions: dict[str, BackfillSubmissionState] = {}

    for plan_id in plan_ids:
        run_path = runs_dir / f"{plan_id}.json"
        run = read_run(run_path)
        if run is None:
            # A plan that an older release submitted to the ObsessionDB console
            # has no local run, so it is not pending here. A local run, if any,
            # still wins.
            submission = read_submission(submissions_dir / f"{plan_id}.json")
            if submission is None:
                required_count += 1
            else:
                submissions[plan_id] = submission
            continue

        if run.status == "running":
            active_runs += 1
        if run.status == "failed":
            failed_runs += 1
        if run.status != "completed":
            required_count += 1

    findings: list[ChxCheckFinding] = []
    if required_count > 0:
        findings.append(
            ChxCheckFinding(
                code="backfill_required_pending",
                message=f"Required backfills pending completion: {required_count}",
                severity=(
                    "error" if fail_check_on_required_pending_backfill else "warn"
                ),
                metadata={"requiredCount": required_count},
            )
        )

    unconfirmed_plan_ids = [
        plan_id
        for plan_id, submission in submissions.items()
        if submission.status != "completed"
    ]
    if unconfirmed_plan_ids:
        findings.append(
            ChxCheckFinding(
                code="backfill_submitted_unverified",
                message=(
                    "Backfill plans submitted to the ObsessionDB console and never"
                    f" confirmed: {len(unconfirmed_plan_ids)}"
                    f" ({', '.join(unconfirmed_plan_ids)}). chkit no longer uses the"
                    " console, so it cannot tell whether their jobs finished. For a job that"
                    ' finished, set "status": "completed" in its marker under'
                    f" {submissions_dir}; otherwise make sure the job has stopped, check the"
                    " target and run the plan with chkit plugin backfill run --plan-id <id>:"
                    " rows the job already wrote can be written again unless the table's"
                    " deduplication drops them (a cutover copy skips the keys already copied),"
                    " and a plan created by submit is not checked against the server it was"
                    " made for."
                ),
                severity=(
                    "error" if fail_check_on_required_pending_backfill else "warn"
                ),
                metadata={"unconfirmedCount": len(unconfirmed_plan_ids)},
            )
        )

    if failed_runs > 0:
        findings.append(
            ChxCheckFinding(
                code="backfill_chunk_failed_retry_exhausted",
                message=f"Backfill runs failed after retry budget: {failed_runs}",
                severity="error",
                metadata={"failedRuns": failed_runs},
            )
        )

    if not fail_check_on_required_pending_backfill:
        findings.append(
            ChxCheckFinding(
                code="backfill_policy_relaxed",
                message=(
                    "Backfill check policy is relaxed:"
                    " failCheckOnRequiredPendingBackfill=false."
                ),
                severity="warn",
            )
        )

    ok = all(finding.severity != "error" for finding in findings)
    return ChxOnCheckResult(
        plugin="backfill",
        evaluated=True,
        ok=ok,
        findings=findings,
        metadata={
            "requiredCount": required_count,
            "activeRuns": active_runs,
            "failedRuns": failed_runs,
            "submittedCount": len(submissions),
            "unconfirmedPlanIds": unconfirmed_plan_ids,
        },
    )


__all__ = ["evaluate_backfill_check"]
