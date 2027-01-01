from __future__ import annotations

import threading
import time
import uuid
from collections.abc import Callable
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from datetime import UTC, datetime
from threading import Lock
from typing import Protocol, TypeAlias, TypeVar

from chkit.clickhouse import client as _client
from chkit.clickhouse.client import SEND_ADMISSION, SendNotAdmittedError
from chkit.clickhouse.replicas import (
    STRICT_READ_SETTINGS,
    all_replicas,
    probe_replica_access,
    string_literal,
)
from chkit.core.jsnum import js_math_round
from chkit_plugin_backfill.types import (
    BackfillChunkState,
    BackfillProgress,
)

_DEFAULT_CONCURRENCY = 3
_DEFAULT_POLL_INTERVAL_MS = 5000
_DEFAULT_MAX_POLL_ERRORS = 10
# Covers query_log's default flush interval of 7.5 s.
_OUTCOME_RECHECK_ATTEMPTS = 5
_OUTCOME_RECHECK_INTERVAL_MS = 2000
_REPLAY_BOUND_MARGIN_MS = 60 * 60 * 1000
_STOP_CHECK_S = 0.05
_ABANDON_GRACE_MS = 1000

# Older formats can list a chunk as pending although it was already submitted.
CHECKPOINT_VERSION = 3

_BuildQuery: TypeAlias = Callable[[str], str]
_OnProgress: TypeAlias = "Callable[[BackfillProgress], None]"


_T = TypeVar("_T")


class StopSignal(Protocol):
    def is_set(self) -> bool: ...

    def wait(self, timeout: float | None = None) -> bool: ...


class BackfillExecutor(Protocol):
    def submit(self, statement: str, query_id: str | None = None) -> str: ...

    def query(self, statement: str) -> object: ...


@dataclass(frozen=True)
class BackfillResult:
    total: int
    completed: int
    failed: int
    progress: BackfillProgress


class BackfillInterruptedError(RuntimeError):
    # keep_lock: a request of the run may still be sent, so the plan's lock must stay.
    def __init__(self, message: str, *, note: str | None = None, keep_lock: bool = False) -> None:
        super().__init__(f"{message} {note}" if note else message)
        self.note = note
        self.keep_lock = keep_lock


class UnknownOutcomeError(RuntimeError):
    pass


def _now_iso() -> str:
    utc = datetime.now(tz=UTC)
    return utc.strftime("%Y-%m-%dT%H:%M:%S.") + f"{utc.microsecond // 1000:03d}Z"


def chunk_query_id(plan_id: str, chunk_id: str) -> str:
    return f"backfill-{plan_id}-{chunk_id}"


def _replay_query_id(plan_id: str, chunk_id: str) -> str:
    # A random id keeps an earlier attempt's query_log rows out; the prefix lets a sync find it.
    return f"{chunk_query_id(plan_id, chunk_id)}-{uuid.uuid4()}"


def _running_state(
    state: BackfillChunkState, row: dict[str, object]
) -> tuple[BackfillChunkState, bool]:
    elapsed = row.get("elapsed")
    next_state = state.model_copy(
        update={
            "status": "running",
            "read_rows": _to_int(row.get("read_rows")),
            "read_bytes": _to_int(row.get("read_bytes")),
            # Never lowered: written rows are evidence that a replay would duplicate them.
            "written_rows": _raised_written_rows(state, _row_count(row.get("written_rows"))),
            "written_bytes": _to_int(row.get("written_bytes")),
            "elapsed_ms": int(js_math_round(float(str(elapsed)) * 1000))
            if elapsed is not None
            else None,
        }
    )
    changed = (
        state.status != "running"
        or state.read_rows != next_state.read_rows
        or state.written_rows != next_state.written_rows
        or state.elapsed_ms != next_state.elapsed_ms
    )
    return next_state, changed


def _get_chunk(progress: BackfillProgress, chunk_id: str) -> BackfillChunkState:
    state = progress.get(chunk_id)
    if state is None:
        msg = f"No progress entry for chunk {chunk_id}"
        raise RuntimeError(msg)
    return state


def _escape_like_prefix(prefix: str) -> str:
    return (
        prefix.replace("'", "''").replace("%", "\\%").replace("_", "\\_")
    )


_ID_BEFORE_SUBMIT_VERSION = 2


def _upgrade_progress(
    plan_id: str,
    chunk_ids: list[str],
    progress: BackfillProgress,
    version: int | None,
) -> BackfillProgress:
    # Older releases may resend an id or save it only after the submit, so the chunk may have run.
    upgraded = dict(progress)
    for chunk_id in chunk_ids:
        saved = progress.get(chunk_id)
        state = (
            saved.model_copy(update={"single_send": None})
            if saved is not None
            else BackfillChunkState(status="pending")
        )
        ids_saved_first = version == _ID_BEFORE_SUBMIT_VERSION
        if ids_saved_first or state.status in {"done", "failed"} or state.query_id is not None:
            if saved is not None:
                upgraded[chunk_id] = state
            continue
        upgraded[chunk_id] = state.model_copy(
            update={"query_id": chunk_query_id(plan_id, chunk_id)}
        )
    return upgraded


def sync_progress(
    executor: BackfillExecutor,
    plan_id: str,
    chunk_ids: list[str],
    progress: BackfillProgress,
    *,
    cluster: str | None = None,
    unprovable_failures: str | None = None,
) -> BackfillProgress:
    # Every replica is read, since a chunk query runs on the replica that received it.
    to_sync = _chunks_to_sync(chunk_ids, progress)
    if not to_sync:
        return progress
    evidence = _read_chunk_queries(
        executor, plan_id, cluster, prefix=f"backfill-{plan_id}-", unprovable=unprovable_failures
    )
    return _apply_evidence(plan_id, to_sync, progress, evidence, final=False).progress


def _chunks_to_sync(chunk_ids: list[str], progress: BackfillProgress) -> list[str]:
    return [
        chunk_id
        for chunk_id in chunk_ids
        if (state := progress.get(chunk_id)) is not None and state.status != "done"
    ]


@dataclass(frozen=True)
class _UnknownAttempt:
    chunk_id: str
    query_id: str
    reason: str


def _reconcile_progress(
    executor: BackfillExecutor,
    plan_id: str,
    chunk_ids: list[str],
    progress: BackfillProgress,
    *,
    cluster: str | None,
    attempts: int,
    interval_ms: int,
    stop: StopSignal | None,
    unprovable: str | None = None,
    persist: Callable[[BackfillProgress], None] | None = None,
) -> tuple[BackfillProgress, list[_UnknownAttempt]]:
    # The last read has no time bound, because replica clocks can differ.
    to_sync = _chunks_to_sync(chunk_ids, progress)
    if not to_sync:
        return progress, []
    current = progress
    persisted = [progress]

    def save() -> None:
        if current != persisted[0]:
            persisted[0] = current
            if persist is not None:
                persist(current)

    def observe(seen: _ChunkEvidence) -> None:
        nonlocal current
        current = _observed_progress(plan_id, to_sync, current, seen)
        _save_during_read(save)

    def read(**scope: object) -> _ChunkEvidence:
        # Saved before query_log is read, so a failed or hung log read loses none of it.
        return _read_chunk_queries(
            executor, plan_id, cluster, unprovable=unprovable, observe=observe, **scope  # type: ignore[arg-type]
        )

    evidence = read(prefix=f"backfill-{plan_id}-")
    unknown: list[_UnknownAttempt] = []
    round_ = 0
    while True:
        passed = _apply_evidence(
            plan_id, to_sync, current, evidence, final=round_ >= attempts
        )
        current = passed.progress
        unknown = [*unknown, *passed.unknown]
        save()
        if not passed.waiting:
            return current, unknown
        to_sync = passed.waiting
        if stop is not None and stop.wait(interval_ms / 1000):
            raise _interrupted_error(plan_id)
        if stop is None:
            time.sleep(interval_ms / 1000)
        states = [_get_chunk(current, chunk_id) for chunk_id in to_sync]
        last = round_ + 1 >= attempts
        evidence = read(
            ids=[
                _attempt_query_id(plan_id, chunk_id, state)
                for chunk_id, state in zip(to_sync, states, strict=True)
            ],
            after=None if last else _earliest_bound(states),
        )
        round_ += 1


def _attempt_query_id(plan_id: str, chunk_id: str, state: BackfillChunkState) -> str:
    if state.query_id is not None:
        return state.query_id
    return chunk_query_id(plan_id, chunk_id)


def _attempt_kind(plan_id: str, chunk_id: str, state: BackfillChunkState) -> str:
    if _attempt_query_id(plan_id, chunk_id, state) != chunk_query_id(plan_id, chunk_id):
        return "replay"
    return "legacy" if state.submitted_at else "first"


def _attempt_may_have_run(state: BackfillChunkState) -> bool:
    # A failure an older release recorded can be a lost connection, not a failed query.
    if state.status in {"submitted", "running", "failed"}:
        return True
    return state.status == "pending" and (
        state.query_id is not None or state.submitted_at is not None
    )


@dataclass(frozen=True)
class _ChunkEvidence:
    running: dict[str, dict[str, object]]
    log_rows: list[dict[str, object]]
    partial: str | None = None
    unprovable: str | None = None
    secondary_running: list[dict[str, object]] = field(default_factory=list)
    secondary_log: list[dict[str, object]] = field(default_factory=list)


def _is_secondary(row: dict[str, object]) -> bool:
    value = row.get("is_initial_query")
    return value is not None and str(value) in {"0", "False"}


def _secondary_reason(secondary: str) -> str:
    return (
        f"it ran a secondary query on another replica or shard (query_id {secondary}), "
        "whose writes system.query_log may show late or not at all, so its failure "
        "proves nothing"
    )


def _contradiction(
    query_id: str, state: BackfillChunkState, evidence: _ChunkEvidence
) -> str | None:
    secondary = state.secondary_query_id or _secondary_query_of(query_id, evidence)
    if secondary is not None:
        return _secondary_reason(secondary)
    written = max(state.written_rows or 0, _own_written_rows(query_id, evidence))
    if written > 0:
        return f"it failed after writing {written} rows, which a replay would write again"
    return None


def _own_written_rows(query_id: str, evidence: _ChunkEvidence) -> int:
    counts = [
        count
        for row in evidence.log_rows
        if str(row.get("query_id")) == query_id
        and (count := _row_count(row.get("written_rows"))) is not None
    ]
    return max([0, *counts])


def _noted_state(
    plan_id: str, chunk_id: str, state: BackfillChunkState, evidence: _ChunkEvidence
) -> BackfillChunkState:
    query_id = _attempt_query_id(plan_id, chunk_id, state)
    update: dict[str, object] = {}
    secondary = _secondary_query_of(query_id, evidence)
    if secondary is not None and state.secondary_query_id is None:
        update["secondary_query_id"] = secondary
    running = evidence.running.get(query_id)
    written = _raised_written_rows(
        state,
        max(
            _own_written_rows(query_id, evidence),
            (_row_count(running.get("written_rows")) or 0) if running is not None else 0,
        ),
    )
    if written != (state.written_rows or 0):
        update["written_rows"] = written
    return state.model_copy(update=update) if update else state


def _raised_written_rows(state: BackfillChunkState, count: int | None) -> int:
    return max(state.written_rows or 0, count or 0)


class _CheckpointSaveError(Exception):
    # Not a read error, so it must end the run instead of being retried.
    def __init__(self, cause: BaseException) -> None:
        super().__init__(str(cause))
        self.cause = cause


def _save_during_read(save: Callable[[], None]) -> None:
    try:
        save()
    except Exception as error:
        raise _CheckpointSaveError(error) from error


_ObserveProcesses: TypeAlias = "Callable[[_ChunkEvidence], None]"


def _observed_progress(
    plan_id: str, chunk_ids: list[str], progress: BackfillProgress, evidence: _ChunkEvidence
) -> BackfillProgress:
    updated = dict(progress)
    for chunk_id in chunk_ids:
        saved = _get_chunk(updated, chunk_id)
        noted = _noted_state(plan_id, chunk_id, saved, evidence)
        if noted is not saved:
            updated[chunk_id] = noted
    return updated


def _secondary_query_of(query_id: str, evidence: _ChunkEvidence) -> str | None:
    # written_rows may not count a secondary query's rows, so its failure proves nothing.
    for row in [*evidence.secondary_log, *evidence.secondary_running]:
        if row.get("initial_query_id") == query_id:
            return str(row.get("query_id"))
    return None


@dataclass(frozen=True)
class _Outcome:
    kind: str
    row: dict[str, object] | None = None
    reason: str | None = None


_FAILURE_TYPES = frozenset({"ExceptionBeforeStart", "ExceptionWhileProcessing"})
_SHARED_ID_REASON = (
    "an older release ran it under the chunk's shared query id, so the failure "
    "in system.query_log may be an earlier attempt's"
)
_RESENT_REASON = (
    "an older release may have sent it more than once under this query id, so the "
    "failure in system.query_log may not be its last send"
)
_NO_OUTCOME_REASON = (
    "it is not running on any replica and system.query_log has no outcome for it"
)


def _classify_attempt(  # noqa: PLR0911, PLR0912 — mirrors the TS classifier
    plan_id: str,
    chunk_id: str,
    state: BackfillChunkState,
    evidence: _ChunkEvidence,
    *,
    final: bool,
) -> _Outcome:
    # Only a failure that provably wrote no row allows a replay; others could write rows twice.
    query_id = _attempt_query_id(plan_id, chunk_id, state)
    running = evidence.running.get(query_id)
    if running is not None:
        return _Outcome("running", running)
    own = [row for row in evidence.log_rows if str(row.get("query_id")) == query_id]
    finish = next((row for row in own if row.get("type") == "QueryFinish"), None)
    if finish is not None:
        return _Outcome("done", finish)
    # The query_log rows behind a proven failure may have aged out.
    if state.status == "failed" and state.single_send is True:
        revoked = _contradiction(query_id, state, evidence)
        return _Outcome("unchanged") if revoked is None else _Outcome("unknown", reason=revoked)
    kind = _attempt_kind(plan_id, chunk_id, state)
    failure = next((row for row in own if row.get("type") in _FAILURE_TYPES), None)
    if failure is not None and state.single_send is True and evidence.partial is None:
        if evidence.unprovable is not None:
            return _Outcome("unknown", reason=evidence.unprovable)
        secondary = state.secondary_query_id or _secondary_query_of(query_id, evidence)
        if secondary is not None:
            return _Outcome("unknown", reason=_secondary_reason(secondary))
        # A missing count, or rows seen by an earlier poll, rules out that nothing was written.
        counts = [_row_count(row.get("written_rows")) for row in own]
        if any(count is None for count in counts):
            return _Outcome(
                "unknown", reason="system.query_log does not say how many rows it wrote"
            )
        written = max([*(count or 0 for count in counts), state.written_rows or 0])
        # A replica that flushes query_log late can still show rows.
        if written == 0:
            return _Outcome("failed", failure) if final else _Outcome("wait")
        return _Outcome(
            "unknown",
            reason=f"it failed after writing {written} rows, which a replay would write again",
        )
    if not _attempt_may_have_run(state):
        return _Outcome("unchanged")
    if not final:
        return _Outcome("wait")
    if failure is not None and kind == "legacy":
        return _Outcome("unknown", reason=_SHARED_ID_REASON)
    if evidence.partial is not None:
        return _Outcome(
            "unknown",
            reason=(
                f"{evidence.partial}, and the replica it can read shows neither a run "
                "of it nor a QueryFinish"
            ),
        )
    if failure is not None:
        return _Outcome("unknown", reason=_RESENT_REASON)
    return _Outcome("unknown", reason=_NO_OUTCOME_REASON)


@dataclass(frozen=True)
class _EvidencePass:
    progress: BackfillProgress
    waiting: list[str]
    unknown: list[_UnknownAttempt]


def _apply_evidence(
    plan_id: str,
    chunk_ids: list[str],
    progress: BackfillProgress,
    evidence: _ChunkEvidence,
    *,
    final: bool,
) -> _EvidencePass:
    updated = _observed_progress(plan_id, chunk_ids, progress, evidence)
    waiting: list[str] = []
    unknown: list[_UnknownAttempt] = []
    for chunk_id in chunk_ids:
        current = _get_chunk(updated, chunk_id)
        query_id = _attempt_query_id(plan_id, chunk_id, current)
        outcome = _classify_attempt(plan_id, chunk_id, current, evidence, final=final)
        if outcome.kind == "running":
            updated[chunk_id] = current.model_copy(
                update={"status": "running", "query_id": query_id}
            )
        elif outcome.kind in {"done", "failed"}:
            updated[chunk_id] = _settled_state(current, query_id, outcome)
        elif outcome.kind == "wait":
            waiting.append(chunk_id)
        elif outcome.kind == "unknown":
            unknown.append(_UnknownAttempt(chunk_id, query_id, outcome.reason or ""))
    return _EvidencePass(updated, waiting, unknown)


def _settled_state(
    current: BackfillChunkState, query_id: str, outcome: _Outcome
) -> BackfillChunkState:
    row = outcome.row or {}
    if outcome.kind == "done":
        return current.model_copy(
            update={
                "status": "done",
                "query_id": query_id,
                "finished_at": _now_iso(),
                "written_rows": _raised_written_rows(current, _row_count(row.get("written_rows"))),
                "written_bytes": _to_int(row.get("written_bytes")),
                "duration_ms": _to_int(row.get("query_duration_ms")),
            }
        )
    return current.model_copy(
        update={
            "status": "failed",
            "query_id": query_id,
            "finished_at": _now_iso(),
            "duration_ms": _to_int(row.get("query_duration_ms")),
            "error": _to_str(row.get("exception")),
        }
    )


def _parse_iso_ms(value: str) -> float:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000


def _earliest_bound(states: list[BackfillChunkState]) -> str | None:
    bounds = [state.submitted_at for state in states]
    present = [bound for bound in bounds if bound is not None]
    if len(present) != len(bounds):
        return None
    return min(present, key=_parse_iso_ms)


def _read_chunk_queries(
    executor: BackfillExecutor,
    plan_id: str,
    cluster: str | None,
    *,
    prefix: str | None = None,
    ids: list[str] | None = None,
    after: str | None = None,
    unprovable: str | None = None,
    observe: _ObserveProcesses | None = None,
) -> _ChunkEvidence:
    try:
        return _read_evidence(
            executor,
            cluster,
            prefix=prefix,
            ids=ids,
            after=after,
            unprovable=unprovable,
            observe=observe,
        )
    except _CheckpointSaveError as error:
        raise error.cause from None
    except Exception as error:
        msg = (
            f"Backfill plan {plan_id}: could not check which chunks are still "
            f"running on the server ({error}). Nothing was submitted — re-run "
            "the resume."
        )
        raise RuntimeError(msg) from error


def _read_evidence(
    executor: BackfillExecutor,
    cluster: str | None,
    *,
    prefix: str | None = None,
    ids: list[str] | None = None,
    after: str | None = None,
    unprovable: str | None = None,
    observe: _ObserveProcesses | None = None,
) -> _ChunkEvidence:
    # Pruned by date with a day of slack, never by start time, since replica clocks can differ.
    def match_on(column: str) -> str:
        if prefix is not None:
            return f"{column} LIKE '{_escape_like_prefix(prefix)}%'"
        return f"{column} IN ({', '.join(string_literal(i) for i in ids or [])})"

    match = match_on("query_id")
    # The initial query's written_rows may not count rows its secondary queries wrote.
    own_or_secondary = (
        f"((user = currentUser() AND {match} AND is_initial_query = 1) OR "
        f"(initial_user = currentUser() AND {match_on('initial_query_id')} "
        "AND is_initial_query = 0))"
    )
    pruning = (
        "\n  AND event_date >= toDate32(parseDateTimeBestEffort("
        f"{string_literal(after)})) - 1"
        if after
        else ""
    )
    access = probe_replica_access(executor, cluster)

    def source(table: str) -> str:
        return all_replicas(access.fanout, table) if access.fanout is not None else table

    running_result = executor.query(
        "SELECT query_id, initial_query_id, is_initial_query, read_rows, read_bytes, "
        "written_rows, written_bytes, elapsed "
        f"FROM {source('system.processes')} "
        f"WHERE {own_or_secondary} "
        f"SETTINGS {STRICT_READ_SETTINGS}"
    )
    running_rows = _rows_of(running_result)
    if observe is not None:
        observe(
            _ChunkEvidence(
                running={
                    str(row.get("query_id")): row
                    for row in running_rows
                    if row.get("query_id") is not None and not _is_secondary(row)
                },
                log_rows=[],
                secondary_running=[row for row in running_rows if _is_secondary(row)],
            )
        )
    log_result = executor.query(
        "SELECT query_id, initial_query_id, is_initial_query, type, written_rows, "
        "written_bytes, query_duration_ms, exception\n"
        f"FROM {source('system.query_log')}\n"
        f"WHERE {own_or_secondary}\n"
        "  AND type IN ('QueryStart', 'QueryFinish', 'ExceptionBeforeStart',"
        f" 'ExceptionWhileProcessing'){pruning}\n"
        "ORDER BY event_time DESC\n"
        f"SETTINGS {STRICT_READ_SETTINGS}"
    )
    log_rows = _rows_of(log_result)
    running = {
        str(row.get("query_id")): row
        for row in running_rows
        if row.get("query_id") is not None and not _is_secondary(row)
    }
    return _ChunkEvidence(
        running=running,
        log_rows=[row for row in log_rows if not _is_secondary(row)],
        secondary_running=[row for row in running_rows if _is_secondary(row)],
        secondary_log=[row for row in log_rows if _is_secondary(row)],
        partial=access.reason if access.kind == "partial" else None,
        unprovable=unprovable,
    )


def _read_replay_bound(executor: BackfillExecutor, plan_id: str) -> str:
    try:
        rows = _rows_of(
            executor.query("SELECT toString(toUnixTimestamp64Milli(now64(3))) AS now_ms")
        )
        now_ms = _to_int(rows[0].get("now_ms")) if rows else None
        if now_ms is None:
            msg = "the server returned no time"
            raise RuntimeError(msg)
    except Exception as error:
        msg = (
            f"Backfill plan {plan_id}: could not read the server time for a replay "
            f"({error}). Nothing was submitted — re-run the resume."
        )
        raise RuntimeError(msg) from error
    bound = datetime.fromtimestamp((now_ms - _REPLAY_BOUND_MARGIN_MS) / 1000, tz=UTC)
    return bound.strftime("%Y-%m-%dT%H:%M:%S.") + f"{bound.microsecond // 1000:03d}Z"


def _unknown_outcome_error(plan_id: str, unknown: list[_UnknownAttempt]) -> UnknownOutcomeError:
    attempts = "; ".join(
        f"chunk {attempt.chunk_id} (query_id {attempt.query_id}): {attempt.reason}"
        for attempt in unknown
    )
    return UnknownOutcomeError(
        f"Backfill plan {plan_id}: the outcome of the last attempt is unknown for "
        f"{attempts}. A chunk whose outcome is unknown is not submitted again, as "
        "it may have written its rows. Re-run the resume once system.query_log "
        "records the outcome, or pass --accept-unknown to replay it under a new "
        "query id, which can write its rows twice."
    )


_UNLESS_LOGGED = (
    "Unless system.query_log shows its outcome, a resume stops on it, and only "
    "--accept-unknown replays it."
)


def _send_failed_error(
    plan_id: str, chunk_id: str, query_id: str, error: BaseException
) -> RuntimeError:
    return RuntimeError(
        f"Backfill plan {plan_id}: the send of chunk {chunk_id} (query_id {query_id}) "
        f"failed: {error} It may have reached the server, so its attempt stays recorded "
        f"as one that may have run. {_UNLESS_LOGGED}"
    )


def _interrupted_error(
    plan_id: str,
    abandoned: list[str] | None = None,
    alive: list[str] | None = None,
    *,
    write_hung: bool = False,
) -> BackfillInterruptedError:
    message = (
        f"Backfill plan {plan_id}: interrupted. No new chunk was submitted; a chunk "
        "already submitted keeps running on the server, and a resume attaches to it."
    )
    hung = (
        "The checkpoint write under way did not finish in time: it may still complete "
        "while this process runs, so the plan's lock stays in place."
        if write_hung
        else None
    )
    if not abandoned:
        if hung is None:
            return BackfillInterruptedError(message)
        return BackfillInterruptedError(message, note=hung, keep_lock=True)
    chunks = f"chunk{'' if len(abandoned) == 1 else 's'} {', '.join(abandoned)}"
    if not alive:
        note = (
            f"The send of {chunks} did not reach the server in time and was abandoned: it "
            "may still have reached it, so its attempt stays recorded as one that may have run. "
            f"{_UNLESS_LOGGED}"
        )
    else:
        note = (
            f"The send of {chunks} did not reach the server in time and could not be stopped "
            f"(chunk{'' if len(alive) == 1 else 's'} {', '.join(alive)}): it may still be sent "
            "while this process runs, so its attempt stays recorded as one that may have run "
            "and the plan's lock stays in place."
        )
    if hung is not None:
        note = f"{note} {hung}"
    return BackfillInterruptedError(message, note=note, keep_lock=bool(alive) or write_hung)


def _admits_at_transport(executor: object) -> bool:
    # A method named submit_once alone does not prove that it sends once.
    return getattr(executor, "transport_admission", False) is True and callable(
        getattr(executor, "submit_once", None)
    )


@dataclass(frozen=True)
class _Handoff:
    may_send: Callable[[], bool]
    release: Callable[[], None]
    attach: Callable[[Callable[[], None]], None]

    def admit(self) -> bool:
        return self.may_send()

    def handed_off(self) -> None:
        self.release()


def run_interruptible(fn: Callable[[], _T], stop: StopSignal | None, plan_id: str) -> _T:
    # A synchronous read cannot be aborted, so a stop leaves its thread behind.
    if stop is None:
        return fn()
    outcome: list[tuple[bool, object]] = []

    def target() -> None:
        try:
            outcome.append((True, fn()))
        except BaseException as error:
            outcome.append((False, error))

    worker = threading.Thread(target=target, name="backfill-read", daemon=True)
    worker.start()
    while not outcome:
        if stop.is_set():
            raise _interrupted_error(plan_id)
        worker.join(_STOP_CHECK_S)
    ok, value = outcome[0]
    if not ok:
        raise value  # type: ignore[misc]
    return value  # type: ignore[return-value]


def _rows_of(result: object) -> list[dict[str, object]]:
    rows = getattr(result, "rows", result)
    if isinstance(rows, list):
        return [row for row in rows if isinstance(row, dict)]
    return []


def _row_count(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, str) and value.isdigit():
        return int(value)
    return None


def _to_int(value: object) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (int, float)):
        return int(value)
    try:
        return int(float(str(value)))
    except ValueError:
        return None


def _to_str(value: object) -> str | None:
    return str(value) if value is not None else None


def execute_backfill(  # noqa: PLR0912, PLR0915 — mirrors the TS loop's structure
    *,
    executor: BackfillExecutor,
    plan_id: str,
    chunk_ids: list[str],
    build_query: _BuildQuery,
    cluster: str | None = None,
    concurrency: int = _DEFAULT_CONCURRENCY,
    poll_interval_ms: int = _DEFAULT_POLL_INTERVAL_MS,
    max_poll_errors: int = _DEFAULT_MAX_POLL_ERRORS,
    on_progress: _OnProgress | None = None,
    resume_from: BackfillProgress | None = None,
    checkpoint_version: int | None = None,
    replay_failed: bool = False,
    accept_unknown: bool = False,
    outcome_recheck_attempts: int = _OUTCOME_RECHECK_ATTEMPTS,
    outcome_recheck_interval_ms: int = _OUTCOME_RECHECK_INTERVAL_MS,
    stop: StopSignal | None = None,
    handoff_timeout_ms: int | None = None,
    unprovable_failures: str | None = None,
) -> BackfillResult:
    # accept_unknown can write a chunk's rows twice; replay_failed cannot.
    if handoff_timeout_ms is None:
        handoff_timeout_ms = _client.SEND_CONNECT_TIMEOUT_MS + 5000
    if stop is not None and not _admits_at_transport(executor):
        msg = (
            "An interruptible backfill needs an executor with transport_admission and "
            "submit_once, which sends once and asks the run's admission at the "
            "transport: another executor could send a chunk after the interrupt returned."
        )
        raise ValueError(msg)
    saved = (
        _upgrade_progress(plan_id, chunk_ids, resume_from, checkpoint_version)
        if resume_from is not None and checkpoint_version != CHECKPOINT_VERSION
        else resume_from
    )
    progress: BackfillProgress = {}
    for chunk_id in chunk_ids:
        resumed = saved.get(chunk_id) if saved is not None else None
        progress[chunk_id] = (
            resumed.model_copy()
            if resumed is not None
            else BackfillChunkState(status="pending")
        )

    unknown: list[_UnknownAttempt] = []
    if resume_from is not None:
        reconcile_from = progress
        sync_write = threading.Condition()
        sync_state = {"writing": False, "sealed": False}

        def persist_sync(next_progress: BackfillProgress) -> None:
            if on_progress is None:
                return
            with sync_write:
                if sync_state["sealed"] or (stop is not None and stop.is_set()):
                    return
                sync_state["writing"] = True
            try:
                on_progress(dict(next_progress))
            finally:
                with sync_write:
                    sync_state["writing"] = False
                    sync_write.notify_all()

        try:
            progress, unknown = run_interruptible(
                lambda: _reconcile_progress(
                    executor,
                    plan_id,
                    chunk_ids,
                    reconcile_from,
                    cluster=cluster,
                    attempts=outcome_recheck_attempts,
                    interval_ms=outcome_recheck_interval_ms,
                    stop=stop,
                    unprovable=unprovable_failures,
                    persist=persist_sync,
                ),
                stop,
                plan_id,
            )
        except BackfillInterruptedError:
            with sync_write:
                sync_state["sealed"] = True
                ended = sync_write.wait_for(
                    lambda: not sync_state["writing"], handoff_timeout_ms / 1000
                )
            if not ended:
                raise _interrupted_error(plan_id, write_hung=True) from None
            raise
    if stop is not None and stop.is_set():
        raise _interrupted_error(plan_id)

    # The new query id is recorded right before its send, so unreached chunks keep their state.
    accepted = {attempt.chunk_id for attempt in unknown} if accept_unknown else set()
    if accept_unknown:
        unknown = []
    replays = {
        chunk_id
        for chunk_id in chunk_ids
        if (state := progress.get(chunk_id)) is not None
        and (chunk_id in accepted or (replay_failed and state.status == "failed"))
    }
    replay_bound = (
        run_interruptible(lambda: _read_replay_bound(executor, plan_id), stop, plan_id)
        if not unknown and replays
        else None
    )

    lock = Lock()
    # Checkpoint writes must stay ordered and never interleave.
    persist_lock = Lock()
    closed = threading.Event()
    dispatch_stopped = threading.Event()

    def write_checkpoint(*, after_close: bool) -> None:
        # close() must not wait for the write lock, only for the write under way.
        if on_progress is None:
            return
        with persist_lock:
            with admission:
                if sealed[0] or (closed.is_set() and not after_close):
                    return
                writing[0] += 1
            try:
                with lock:
                    snapshot = dict(progress)
                on_progress(snapshot)
            finally:
                with admission:
                    writing[0] -= 1
                    admission.notify_all()

    def emit_progress() -> None:
        write_checkpoint(after_close=False)

    def first_report() -> None:
        if stop is None:
            emit_progress()
            return
        failure: list[BaseException] = []

        def write() -> None:
            try:
                emit_progress()
            except BaseException as error:
                failure.append(error)

        writer = threading.Thread(target=write, name="backfill-first-checkpoint", daemon=True)
        writer.start()
        while writer.is_alive():
            if stop.is_set():
                raise close()
            writer.join(_STOP_CHECK_S)
        if failure:
            raise failure[0]

    admission = threading.Condition(Lock())
    admitted = [0]
    in_flight: dict[str, Callable[[], None]] = {}
    abandons: dict[str, Callable[[], None]] = {}
    abandoning = [False]
    writing = [0]
    sealed = [False]
    single_send = _admits_at_transport(executor)

    def stopping() -> bool:
        return (
            closed.is_set()
            or dispatch_stopped.is_set()
            or (stop is not None and stop.is_set())
        )

    def may_send() -> bool:
        with admission:
            return not stopping()

    def admit() -> bool:
        with admission:
            if stopping():
                return False
            admitted[0] += 1
            return True

    def release() -> None:
        with admission:
            admitted[0] -= 1
            admission.notify_all()

    def close() -> BackfillInterruptedError:
        # No checkpoint write may start once this returns; a send still under way keeps the lock.
        deadline = time.monotonic() + handoff_timeout_ms / 1000

        def left(at_least: float = 0.0) -> float:
            return max(at_least, deadline - time.monotonic())

        with admission:
            closed.set()
            dispatch_stopped.set()
            handed = admission.wait_for(lambda: admitted[0] == 0, left())
            abandoned: list[str] = []
            stuck: list[tuple[Callable[[], None], Callable[[], None]]] = []
            if not handed:
                abandoning[0] = True
                abandoned = sorted(in_flight)
                stuck = [
                    (abandons[chunk_id], in_flight[chunk_id])
                    for chunk_id in abandoned
                    if chunk_id in abandons
                ]
        # Abandon before releasing, so no request is written after its release.
        for abandon, release_chunk in stuck:
            abandon()
            release_chunk()
        grace = _ABANDON_GRACE_MS / 1000
        with admission:
            if abandoned:
                admission.wait_for(lambda: admitted[0] == 0, grace)
            admission.wait_for(lambda: writing[0] == 0, left(grace if abandoned else 0.0))
            sealed[0] = True
            alive = sorted(in_flight) if abandoned else []
            write_hung = writing[0] > 0
        return _interrupted_error(plan_id, abandoned, alive, write_hung=write_hung)

    # Saved before any submit: a pending chunk without a query id then was never submitted.
    first_report()

    # Submitting these chunks again could write their rows twice.
    if unknown:
        raise _unknown_outcome_error(plan_id, unknown)

    def set_chunk(chunk_id: str, next_state: BackfillChunkState) -> None:
        if closed.is_set():
            return
        with lock:
            progress[chunk_id] = next_state
        emit_progress()

    # A finished attempt's outcome reaches query_log only after its flush interval.
    empty_window_ms = max(
        outcome_recheck_attempts * outcome_recheck_interval_ms,
        max_poll_errors * poll_interval_ms,
    )

    def poll_chunk(  # noqa: PLR0912 — mirrors the TS pollChunk
        initial: BackfillChunkState, chunk_id: str
    ) -> _UnknownAttempt | None:
        state = initial
        errors = 0
        empty_since: float | None = None
        while state.status in {"submitted", "running"} and not closed.is_set():
            time.sleep(poll_interval_ms / 1000)
            query_id = state.query_id
            if query_id is None:
                break
            final = (
                empty_since is not None
                and time.monotonic() * 1000 - empty_since >= empty_window_ms
            )
            def observe(seen: _ChunkEvidence) -> None:
                nonlocal state
                observed = _noted_state(plan_id, chunk_id, state, seen)
                if observed is not state:
                    state = observed
                    saving = state
                    _save_during_read(lambda: set_chunk(chunk_id, saving))

            try:
                evidence = _read_evidence(
                    executor,
                    cluster,
                    ids=[query_id],
                    after=None if final else state.submitted_at,
                    unprovable=unprovable_failures,
                    observe=observe,
                )
                noted = _noted_state(plan_id, chunk_id, state, evidence)
                outcome = _classify_attempt(plan_id, chunk_id, noted, evidence, final=final)
            except _CheckpointSaveError as error:
                # A failed checkpoint save is not a read error to retry.
                raise error.cause from None
            except Exception as error:
                errors += 1
                if errors >= max_poll_errors:
                    return _UnknownAttempt(
                        chunk_id,
                        query_id,
                        f"lost contact with the server after {errors} consecutive "
                        f"poll errors ({error})",
                    )
                continue
            errors = 0
            saw_more = noted is not state
            state = noted
            if outcome.kind == "running":
                empty_since = None
                next_state, changed = _running_state(state, outcome.row or {})
                if changed or saw_more:
                    state = next_state
                    set_chunk(chunk_id, state)
            elif outcome.kind in {"done", "failed"}:
                state = _settled_state(state, query_id, outcome)
                set_chunk(chunk_id, state)
            elif outcome.kind == "unknown":
                # Stop dispatch before this save, which can wait behind another chunk's write.
                dispatch_stopped.set()
                if saw_more:
                    set_chunk(chunk_id, state)
                return _UnknownAttempt(chunk_id, query_id, outcome.reason or "")
            else:
                if saw_more:
                    set_chunk(chunk_id, state)
                if empty_since is None:
                    empty_since = time.monotonic() * 1000
        return None

    def run_chunk(chunk_id: str) -> _UnknownAttempt | None:
        if chunk_id in replays and replay_bound is not None:
            with lock:
                previous = _get_chunk(progress, chunk_id)
            return send(
                chunk_id,
                previous,
                BackfillChunkState(
                    status="pending",
                    query_id=_replay_query_id(plan_id, chunk_id),
                    submitted_at=replay_bound,
                    single_send=True if single_send else None,
                ),
            )

        with lock:
            state = _get_chunk(progress, chunk_id)

        if state.status in {"done", "failed"}:
            return None

        if state.status in {"submitted", "running"}:
            if state.query_id is None:
                set_chunk(chunk_id, state.model_copy(update={"status": "pending"}))
            else:
                return poll_chunk(state, chunk_id)

        # Saved before the submit, so a crash leaves a chunk that may have run.
        with lock:
            pending = _get_chunk(progress, chunk_id)
        if pending.query_id is not None:
            return None
        return send(
            chunk_id,
            pending,
            pending.model_copy(
                update={
                    "query_id": chunk_query_id(plan_id, chunk_id),
                    "single_send": True if single_send else None,
                }
            ),
        )

    def record(chunk_id: str, next_state: BackfillChunkState) -> None:
        with lock:
            progress[chunk_id] = next_state
        write_checkpoint(after_close=True)

    def send(  # noqa: PLR0915 — mirrors the TS send
        chunk_id: str, previous: BackfillChunkState, attempt: BackfillChunkState
    ) -> _UnknownAttempt | None:
        # Admitted before its record is saved: close() waits for admitted chunks only.
        query_id = attempt.query_id or ""
        sql = build_query(chunk_id)
        # Connection setup may stall, so it runs before the admission that close() waits for.
        prepare = getattr(executor, "prepare_submit_once", None)
        if single_send and callable(prepare):
            prepare()
        if not admit():
            return None
        released = [False]

        def release_once() -> None:
            with admission:
                if released[0]:
                    return
                released[0] = True
                in_flight.pop(chunk_id, None)
                abandons.pop(chunk_id, None)
            release()

        def attach(abandon: Callable[[], None]) -> None:
            with admission:
                if released[0]:
                    return
                if not abandoning[0]:
                    abandons[chunk_id] = abandon
                    return
            abandon()
            release_once()

        with admission:
            in_flight[chunk_id] = release_once

        token = None
        try:
            record(chunk_id, attempt)
            if not may_send():
                record(chunk_id, previous)
                return None
            # A plain submit may resend the INSERT under the same id.
            submit_once = getattr(executor, "submit_once", None)
            if single_send and callable(submit_once):
                token = SEND_ADMISSION.set(_Handoff(may_send, release_once, attach))
                submit_once(sql, query_id)
            elif callable(submit_once):
                release_once()
                submit_once(sql, query_id)
            else:
                release_once()
                executor.submit(sql, query_id)
        except SendNotAdmittedError:
            record(chunk_id, previous)
            return None
        except Exception as error:
            raise _send_failed_error(plan_id, chunk_id, query_id, error) from error
        finally:
            if token is not None:
                SEND_ADMISSION.reset(token)
            release_once()
        with lock:
            submitted = _get_chunk(progress, chunk_id).model_copy(
                update={"status": "submitted", "query_id": query_id}
            )
        set_chunk(chunk_id, submitted)

        return poll_chunk(submitted, chunk_id)

    def guarded(chunk_id: str) -> _UnknownAttempt | None:
        if dispatch_stopped.is_set():
            return None
        try:
            lost = run_chunk(chunk_id)
        except BaseException:
            dispatch_stopped.set()
            raise
        if lost is not None:
            dispatch_stopped.set()
        return lost

    poll_unknown: list[_UnknownAttempt] = []
    first_error: BaseException | None = None
    if chunk_ids:
        pool = ThreadPoolExecutor(max_workers=max(1, concurrency))
        interrupted = False
        try:
            futures: list[Future[_UnknownAttempt | None]] = [
                pool.submit(guarded, chunk_id) for chunk_id in chunk_ids
            ]
            pending_futures = set(futures)
            while pending_futures:
                if stop is not None and stop.is_set():
                    interrupted = True
                    raise close()
                _done, pending_futures = wait(
                    pending_futures, timeout=_STOP_CHECK_S, return_when=FIRST_COMPLETED
                )
            # A chunk refused during the last wait did not run, so the run must not end as complete.
            if stop is not None and stop.is_set():
                interrupted = True
                raise close()
            for future in futures:
                error = future.exception()
                if error is not None:
                    first_error = first_error or error
                elif (lost := future.result()) is not None:
                    poll_unknown.append(lost)
        finally:
            pool.shutdown(wait=not interrupted, cancel_futures=True)
    if first_error is not None:
        raise first_error
    if poll_unknown:
        raise _unknown_outcome_error(plan_id, poll_unknown)

    with lock:
        completed = sum(
            1
            for chunk_id in chunk_ids
            if _get_chunk(progress, chunk_id).status == "done"
        )
        failed = sum(
            1
            for chunk_id in chunk_ids
            if _get_chunk(progress, chunk_id).status == "failed"
        )
        final_progress = dict(progress)

    return BackfillResult(
        total=len(chunk_ids),
        completed=completed,
        failed=failed,
        progress=final_progress,
    )


__all__ = [
    "CHECKPOINT_VERSION",
    "BackfillExecutor",
    "BackfillInterruptedError",
    "BackfillResult",
    "StopSignal",
    "UnknownOutcomeError",
    "chunk_query_id",
    "execute_backfill",
    "run_interruptible",
    "sync_progress",
]
