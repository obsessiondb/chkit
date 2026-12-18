"""Backfill ``on_check`` tests — port of ``packages/plugin-backfill/src/check.test.ts``."""

from __future__ import annotations

import json
from pathlib import Path

from chkit.core.model import (
    ChxResolvedCheckConfig,
    ChxResolvedConfig,
    ChxResolvedSafetyConfig,
)
from chkit.plugins import ChxCheckFinding
from chkit_plugin_backfill.check import evaluate_backfill_check
from chkit_plugin_backfill.state import (
    backfill_paths,
    compute_backfill_state_dir,
    write_json,
)
from chkit_plugin_backfill.types import BackfillRunState, BackfillRunStatus

PLAN_ID = "0123456789abcdef"
TARGET = "app.events"


def test_fails_on_a_saved_plan_with_no_local_run(tmp_path: Path) -> None:
    config, config_path, _state_dir = _setup_plan(tmp_path)

    result = evaluate_backfill_check(
        config_path=config_path,
        config=config,
        fail_check_on_required_pending_backfill=True,
    )

    assert result.ok is False
    assert [finding.code for finding in result.findings] == ["backfill_required_pending"]
    assert result.metadata == {
        "requiredCount": 1,
        "activeRuns": 0,
        "failedRuns": 0,
        "submittedCount": 0,
        "unconfirmedPlanIds": [],
    }


def test_fails_on_a_plan_submitted_to_the_console_and_never_confirmed_unless_the_policy_is_relaxed(
    tmp_path: Path,
) -> None:
    config, config_path, state_dir = _setup_plan(tmp_path)
    _write_submission(state_dir)

    strict = evaluate_backfill_check(
        config_path=config_path,
        config=config,
        fail_check_on_required_pending_backfill=True,
    )
    relaxed = evaluate_backfill_check(
        config_path=config_path,
        config=config,
        fail_check_on_required_pending_backfill=False,
    )

    assert strict.ok is False
    assert strict.findings == [
        ChxCheckFinding(
            code="backfill_submitted_unverified",
            message=(
                "Backfill plans submitted to the ObsessionDB console and never confirmed: "
                f"1 ({PLAN_ID}). "
                "chkit no longer uses the console, so it cannot tell whether their jobs finished. "
                'For a job that finished, set "status": "completed" in its marker under '
                f"{state_dir / 'submissions'}; "
                "otherwise make sure the job has stopped, check the target and run the plan "
                "with chkit plugin backfill run --plan-id <id>: rows the job already wrote can "
                "be written again unless the table's deduplication drops them (a cutover copy "
                "skips the keys already copied), and a plan created by submit is not checked "
                "against the server it was made for."
            ),
            severity="error",
            metadata={"unconfirmedCount": 1},
        )
    ]
    assert strict.metadata == {
        "requiredCount": 0,
        "activeRuns": 0,
        "failedRuns": 0,
        "submittedCount": 1,
        "unconfirmedPlanIds": [PLAN_ID],
    }
    assert relaxed.ok is True
    assert [(f.code, f.severity) for f in relaxed.findings] == [
        ("backfill_submitted_unverified", "warn"),
        ("backfill_policy_relaxed", "warn"),
    ]


def test_names_every_unconfirmed_plan_in_plan_id_order(tmp_path: Path) -> None:
    config, config_path, state_dir = _setup_plan(tmp_path)
    other = "00000000000000aa"
    write_json(backfill_paths(state_dir, other).plan_path, {})
    _write_submission(state_dir)
    _write_submission(state_dir, plan_id=other)

    result = evaluate_backfill_check(
        config_path=config_path,
        config=config,
        fail_check_on_required_pending_backfill=True,
    )

    [finding] = result.findings
    assert finding.message.startswith(
        "Backfill plans submitted to the ObsessionDB console and never confirmed: "
        f"2 ({other}, {PLAN_ID}). "
    )
    assert finding.metadata == {"unconfirmedCount": 2}
    assert result.metadata is not None
    assert result.metadata["unconfirmedPlanIds"] == [other, PLAN_ID]


def test_passes_a_confirmed_submitted_plan(tmp_path: Path) -> None:
    config, config_path, state_dir = _setup_plan(tmp_path)
    _write_submission(
        state_dir, status="completed", confirmedAt="2026-01-01T01:00:00.000Z"
    )

    result = evaluate_backfill_check(
        config_path=config_path,
        config=config,
        fail_check_on_required_pending_backfill=True,
    )

    assert result.ok is True
    assert result.findings == []
    assert result.metadata == {
        "requiredCount": 0,
        "activeRuns": 0,
        "failedRuns": 0,
        "submittedCount": 1,
        "unconfirmedPlanIds": [],
    }


def test_still_fails_on_an_unsubmitted_plan_next_to_a_submitted_one(
    tmp_path: Path,
) -> None:
    config, config_path, state_dir = _setup_plan(tmp_path)
    write_json(backfill_paths(state_dir, "fedcba9876543210").plan_path, {})
    _write_submission(state_dir)

    result = evaluate_backfill_check(
        config_path=config_path,
        config=config,
        fail_check_on_required_pending_backfill=True,
    )

    assert result.ok is False
    assert [(f.code, f.severity) for f in result.findings] == [
        ("backfill_required_pending", "error"),
        ("backfill_submitted_unverified", "error"),
    ]
    assert result.metadata is not None
    assert result.metadata["requiredCount"] == 1
    assert result.metadata["submittedCount"] == 1
    assert result.metadata["unconfirmedPlanIds"] == [PLAN_ID]


def test_judges_a_submitted_plan_by_its_local_run_once_one_exists(
    tmp_path: Path,
) -> None:
    config, config_path, state_dir = _setup_plan(tmp_path)
    _write_submission(state_dir)
    _write_run(state_dir, "failed")

    failed = evaluate_backfill_check(
        config_path=config_path,
        config=config,
        fail_check_on_required_pending_backfill=True,
    )
    assert failed.ok is False
    assert failed.metadata == {
        "requiredCount": 1,
        "activeRuns": 0,
        "failedRuns": 1,
        "submittedCount": 0,
        "unconfirmedPlanIds": [],
    }

    _write_run(state_dir, "completed")
    completed = evaluate_backfill_check(
        config_path=config_path,
        config=config,
        fail_check_on_required_pending_backfill=True,
    )
    assert completed.ok is True
    assert completed.findings == []
    assert completed.metadata == {
        "requiredCount": 0,
        "activeRuns": 0,
        "failedRuns": 0,
        "submittedCount": 0,
        "unconfirmedPlanIds": [],
    }


def test_reads_the_marker_from_a_custom_state_dir(tmp_path: Path) -> None:
    config, config_path, state_dir = _setup_plan(tmp_path, "./backfill-state")
    _write_submission(state_dir)

    result = evaluate_backfill_check(
        config_path=config_path,
        config=config,
        state_dir="./backfill-state",
        fail_check_on_required_pending_backfill=True,
    )

    assert result.ok is False
    assert result.metadata is not None
    assert result.metadata["submittedCount"] == 1
    [finding] = result.findings
    assert f"in its marker under {tmp_path / 'backfill-state' / 'submissions'}; " in finding.message


def _write_submission(state_dir: Path, *, plan_id: str = PLAN_ID, **confirmed: str) -> None:
    path = Path(backfill_paths(state_dir, plan_id).submission_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    marker = {
        "planId": plan_id,
        "target": TARGET,
        "jobId": "job-123",
        "submittedAt": "2026-01-01T00:00:00.000Z",
        **confirmed,
    }
    path.write_text(json.dumps(marker, indent=2) + "\n", encoding="utf-8")


def _setup_plan(
    tmp_path: Path, state_dir_option: str | None = None
) -> tuple[ChxResolvedConfig, Path, Path]:
    config = ChxResolvedConfig(
        schema_=["./schema.py"],
        out_dir="./out",
        migrations_dir="./m",
        meta_dir="./chkit/meta",
        check=ChxResolvedCheckConfig(
            fail_on_pending=False, fail_on_checksum_mismatch=True, fail_on_drift=False
        ),
        safety=ChxResolvedSafetyConfig(allow_destructive=False),
    )
    config_path = tmp_path / "clickhouse.config.py"
    state_dir = compute_backfill_state_dir(config, config_path, state_dir_option)
    write_json(backfill_paths(state_dir, PLAN_ID).plan_path, {})
    return config, config_path, state_dir


def _write_run(state_dir: Path, status: BackfillRunStatus) -> None:
    run = BackfillRunState(
        plan_id=PLAN_ID,
        target=TARGET,
        status=status,
        started_at="2026-01-01T00:00:00.000Z",
        updated_at="2026-01-01T00:00:00.000Z",
    )
    write_json(backfill_paths(state_dir, PLAN_ID).run_path, run)
