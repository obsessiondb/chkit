from __future__ import annotations

import hashlib
import re
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Literal, TypeVar

from chkit import __version__
from chkit.cli.commands.migrate_errors import MigrateError, in_progress_checksum_mismatch_error
from chkit.cli.commands.migrate_interrupt import as_cleanup
from chkit.cli.commands.migrate_lock import async_without_lock_accepted, migrate_lock_disabled
from chkit.cli.commands.migrate_query_intents import QueryContext, QueryTracker
from chkit.cli.commands.migrate_recovery import (
    assert_completed_statement,
    has_statement_progress,
)
from chkit.cli.journal_store import (
    JournalStore,
    MigrationRowState,
    OperationState,
    resolve_journal_table_name,
)
from chkit.cli.logging_setup import debug
from chkit.cli.safety_markers import rejection_runs_nothing
from chkit.clickhouse.client import (
    SUBMIT_CONNECT_TIMEOUT_SECONDS,
    ClickHouseClient,
    QueryStatus,
    SubmitNotSentError,
    clickhouse_error_message,
)
from chkit.core.jsnum import js_math_round, js_number_to_string, js_to_fixed

POLL_INTERVAL_SECONDS = 5.0
_FIRST_INTERVAL_WAITS = (0.05, 0.15, 0.3, 0.5)
# Allows for replica clock skew; the bound lets query_log prune its partitions.
QUERY_LOG_MARGIN_MS = 3_600_000
MAX_TRANSIENT_POLL_ERRORS = 20
ATTEMPT_RECORD_MARKER = (
    "submitted under its own query id; a retry reads its outcome from system.query_log"
)
# Stored in the journal and matched by re-runs, so the text must not change.
PREPARED_RECORD_MARKER = "prepared under its own query id; not submitted yet"
# query_log is flushed every 7.5 s by default, so an ended attempt can be missing from it.
QUERY_LOG_FLUSH_RECHECKS = 5
MAX_UNKNOWN_POLLS = 20
QUERY_LOG_FLUSH_RECHECK_INTERVAL_SECONDS = 2.0
# Mutations, replicated ALTERs and ON CLUSTER DDL finish once queued unless told to wait.
ASYNC_COMPLETION_SETTINGS: dict[str, str] = {
    "mutations_sync": "2",
    "alter_sync": "2",
    "distributed_ddl_task_timeout": "-1",
    "distributed_ddl_output_mode": "throw",
}


def async_submit_settings(sql: str, settings: dict[str, str] | None) -> dict[str, str] | None:
    if rejection_runs_nothing(sql):
        return settings
    # ClickHouse before 24.4 rejects lightweight_deletes_sync as an unknown setting.
    deletes = (
        {}
        if settings is None or "lightweight_deletes_sync" not in settings
        else {"lightweight_deletes_sync": "2"}
    )
    return {**(settings or {}), **ASYNC_COMPLETION_SETTINGS, **deletes}


_QUERY_LOG_ACCESS_DENIED = re.compile(
    r"(ACCESS_DENIED|Code: 497|Not enough privileges)[\s\S]*query_log"
    r"|query_log[\s\S]*(ACCESS_DENIED|Code: 497)"
)
SUBMIT_THREAD_NAME = "chkit-async-submit"
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_BYTES_KIB = 1024
_BYTES_MIB = _BYTES_KIB * 1024
_BYTES_GIB = _BYTES_MIB * 1024
_ROWS_K = 1_000
_ROWS_M = 1_000_000


AsyncApplyKind = Literal["completed", "skipped"]


@dataclass(frozen=True, slots=True)
class AsyncApplyResult:
    kind: AsyncApplyKind
    operation: OperationState


@dataclass(frozen=True, slots=True)
class AsyncApplyInput:
    client: ClickHouseClient
    journal_store: JournalStore
    sql: str
    migration_name: str
    migration_checksum: str
    statement_index: int
    operation_type: str
    operation_key: str
    fingerprint: str
    before_retry: str | None
    log: Callable[[str], None]
    poll_interval_seconds: float = POLL_INTERVAL_SECONDS
    settings: dict[str, str] | None = None
    query_tracker: QueryTracker | None = None
    lockless_bootstrap: bool = False
    known: KnownOutcome | None = None


def iso_without_zone(dt: datetime) -> str:
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3]


def make_deterministic_query_id(
    database: str, journal_table: str, migration_name: str, statement_index: int
) -> str:
    digest = hashlib.sha256(
        f"chkit:{database}:{journal_table}:{migration_name}:{statement_index}".encode()
    ).hexdigest()
    return (
        f"{digest[:8]}-{digest[8:12]}-{digest[12:16]}-{digest[16:20]}-{digest[20:32]}"
    )


def fresh_migration_state(name: str, checksum: str) -> MigrationRowState:
    return MigrationRowState(
        name=name,
        applied_at="1970-01-01 00:00:00.000",
        checksum=checksum,
        chkit_version="",
        migration_completed=False,
        operations=[],
    )


def upsert_operation(
    state: MigrationRowState, op: OperationState, now_iso: str
) -> MigrationRowState:
    others = [o for o in state.operations if o.operation_index != op.operation_index]
    operations = sorted([*others, op], key=lambda o: o.operation_index)
    return state.model_copy(
        update={
            "applied_at": now_iso,
            "operations": operations,
            "migration_completed": state.migration_completed,
        }
    )


def _first_line(value: str) -> str:
    return value.split("\n", 1)[0]


def _format_rows(value: int | None) -> str:
    if value is None or value == 0:
        return "0 rows"
    if value >= _ROWS_M:
        return f"{js_to_fixed(float(value) / _ROWS_M, 2)}M rows"
    if value >= _ROWS_K:
        return f"{js_to_fixed(float(value) / _ROWS_K, 1)}K rows"
    return f"{value} rows"


def _format_bytes(value: int | None) -> str:
    if value is None or value == 0:
        return "0 B"
    if value >= _BYTES_GIB:
        return f"{js_to_fixed(float(value) / _BYTES_GIB, 2)} GiB"
    if value >= _BYTES_MIB:
        return f"{js_to_fixed(float(value) / _BYTES_MIB, 1)} MiB"
    if value >= _BYTES_KIB:
        return f"{js_to_fixed(float(value) / _BYTES_KIB, 1)} KiB"
    return f"{value} B"


def _progress_line(label: str, status: QueryStatus, elapsed_sec: int) -> str:
    rows = _format_rows(status.written_rows)
    byte_str = _format_bytes(status.written_bytes)
    return f"  {label}: written={rows} ({byte_str}), elapsed {elapsed_sec}s"


def _describe_error(error: BaseException) -> str:
    return clickhouse_error_message(error)


_T = TypeVar("_T")


class _Submission:
    # Also the request's guard: once given up, the request was written or never starts.
    def __init__(self, submit: Callable[[_Submission], object]) -> None:
        self.error: Exception | None = None
        self._cond = threading.Condition()
        self._cancelled = False
        self._state = "idle"
        self._written = False
        self._excluded: bool | None = None
        # A daemon, so an interrupted run exits while the request is open.
        self._thread = threading.Thread(
            target=self._run, args=(submit,), name=SUBMIT_THREAD_NAME, daemon=True
        )

    def start(self) -> None:
        self._thread.start()

    def _run(self, submit: Callable[[_Submission], object]) -> None:
        try:
            submit(self)
        except Exception as error:
            self.error = error
        finally:
            with self._cond:
                self._state = "done"
                self._cond.notify_all()

    def __call__(self) -> None:
        with self._cond:
            if self._cancelled:
                msg = "The run stopped without an outcome; the submit was not sent"
                raise RuntimeError(msg)
            self._state = "connecting"

    def begin_write(self) -> None:
        with self._cond:
            if self._cancelled:
                msg = "The run stopped without an outcome; the submit was not sent"
                raise RuntimeError(msg)
            self._state = "writing"
            self._written = True

    def end_write(self) -> None:
        with self._cond:
            if self._state == "writing":
                self._state = "sent"
                self._cond.notify_all()

    def first_write(self, write: Callable[[], _T]) -> _T:
        self.begin_write()
        try:
            return write()
        finally:
            self.end_write()

    def commit(self) -> None:
        self.first_write(lambda: None)

    def abandon(self) -> bool:
        # The run, and its migrate lock, must outlast a write in progress.
        with self._cond:
            self._cancelled = True
            if self._excluded is not None:
                return self._excluded
            excluded = self._cond.wait_for(
                lambda: self._state != "connecting", SUBMIT_CONNECT_TIMEOUT_SECONDS + 5
            )
            self._cond.wait_for(lambda: self._state != "writing")
            self._excluded = excluded
            return excluded

    def abandon_unsent(self) -> bool:
        excluded = self.abandon()
        with self._cond:
            return excluded and not self._written

    @property
    def abandoned(self) -> bool:
        with self._cond:
            return self._cancelled

    def wait(self) -> Exception | None:
        self._thread.join()
        return self.error


def apply_async_statement(input_: AsyncApplyInput) -> AsyncApplyResult:  # noqa: PLR0912
    client = input_.client
    journal_store = input_.journal_store

    initial_state = _accept_changed_checksum(
        journal_store.read_migration_state(input_.migration_name),
        input_.migration_name,
        input_.migration_checksum,
    )
    prior_op = None
    if initial_state is not None:
        prior_op = next(
            (
                o
                for o in initial_state.operations
                if o.operation_index == input_.statement_index
            ),
            None,
        )

    if initial_state is not None and prior_op is not None and prior_op.status == "completed":
        assert_completed_statement(
            initial_state,
            migration=input_.migration_name,
            index=input_.statement_index,
            fingerprint=input_.fingerprint,
            cli_version=__version__,
        )
        input_.log(
            f"  {input_.operation_type}: query_id={prior_op.query_id} already "
            f"completed in prior run — skipping"
        )
        return AsyncApplyResult(kind="skipped", operation=prior_op)

    server_now_ms, database = _read_server_state(client)
    # Without a record, check the id an earlier release used: its attempt may be running.
    query_id = (prior_op.query_id if prior_op is not None else "") or make_deterministic_query_id(
        database,
        resolve_journal_table_name(),
        input_.migration_name,
        input_.statement_index,
    )
    known = reusable_outcome(input_.known, prior_op, input_.fingerprint)
    recorded = known or resolve_recorded_attempt(
        client,
        journal_store=journal_store,
        migration_name=input_.migration_name,
        op=prior_op,
        fingerprint=input_.fingerprint,
        sql=input_.sql,
        query_id=query_id,
        operation_type=input_.operation_type,
        log=input_.log,
    )
    if recorded.kind == "running":
        return _attach(input_, initial_state, prior_op, query_id, recorded)

    # Its run ended before it journaled the outcome: record it, do not resubmit.
    if (
        recorded.kind == "finished"
        and recorded.status is not None
        and initial_state is not None
        and prior_op is not None
    ):
        return _record_finished_attempt(input_, initial_state, prior_op, recorded.status)

    # It may have finished, so running it again could load its rows twice.
    if recorded.kind == "unknown":
        raise outcome_unknown_error(
            input_.operation_type,
            input_.statement_index,
            input_.migration_name,
            query_id,
            recorded.reason,
        )
    _assert_lock_held(input_)

    # A random id, recorded before its submit: no other run can submit under it.
    attempt_query_id = str(uuid.uuid4())
    # Never sent, so it ran nothing: before-retry SQL must not run.
    if recorded.kind == "unsent":
        input_.log(
            f"  {input_.operation_type}: previous attempt of query_id={query_id} was never "
            f"sent — submitting async (query_id={attempt_query_id})"
        )
    elif prior_op is not None:
        prior_status: str = prior_op.status
        prior_error = prior_op.last_error
        if recorded.kind == "failed":
            prior_status = "failed"
            prior_error = recorded.error
        err_tail = f": {_first_line(prior_error)}" if prior_error else ""
        input_.log(
            f"  {input_.operation_type}: previous attempt of query_id={query_id} is "
            f"no longer running (status={prior_status}{err_tail}) — "
            f"running before-retry then resubmitting as query_id={attempt_query_id}"
        )
        # Journaled failed before compensating: a re-run must not take its late QueryFinish.
        if (
            recorded.kind == "failed"
            and initial_state is not None
            and input_.before_retry is not None
        ):
            _journal_attempt_failed(journal_store, initial_state, prior_op, prior_error)
        if input_.before_retry is not None:
            _execute_before_retry(input_, input_.before_retry)
    else:
        input_.log(
            f"  {input_.operation_type}: submitting async (query_id={attempt_query_id})"
        )

    # On the server clock, which also stamps query_log.
    started_at = iso_without_zone(_EPOCH + timedelta(milliseconds=server_now_ms))

    base_state = initial_state or fresh_migration_state(
        input_.migration_name, input_.migration_checksum
    )
    back_to_prepared = _record_attempt(input_, base_state, attempt_query_id, started_at)
    try:
        state_after_start = journal_store.read_migration_state(input_.migration_name)
        if input_.query_tracker is not None:
            input_.query_tracker.record_async(
                QueryContext(
                    input_.migration_name, input_.statement_index,
                    input_.sql, input_.before_retry,
                ),
                attempt_query_id,
            )
        poll_after_time = _query_log_lower_bound(server_now_ms)
        submission = _Submission(
            lambda before_send: client.submit(
                input_.sql,
                query_id=attempt_query_id,
                settings=async_submit_settings(input_.sql, input_.settings),
                before_send=before_send,
            )
        )
    except BaseException as error:
        back_to_prepared(error)
        raise

    return _start_and_poll(
        input_,
        submission,
        back_to_prepared,
        migration_state=state_after_start,
        query_id=attempt_query_id,
        poll_after_time=poll_after_time,
        started_at=started_at,
    )


def _start_and_poll(
    input_: AsyncApplyInput,
    submission: _Submission,
    back_to_prepared: Callable[[BaseException], None],
    *,
    migration_state: MigrationRowState | None,
    query_id: str,
    poll_after_time: str,
    started_at: str,
) -> AsyncApplyResult:
    # Every stop must give the submit up before the migrate lock is released.
    polling = False
    try:
        submission.start()
        polling = True
        return _poll_until_terminal(
            input_=input_,
            migration_state=migration_state,
            query_id=query_id,
            poll_after_time=poll_after_time,
            submission=submission,
            started_at=started_at,
            fingerprint=input_.fingerprint,
            back_to_prepared=back_to_prepared,
        )
    except BaseException as error:
        if submission.abandon_unsent() and not polling:
            back_to_prepared(error)
        raise


def _assert_lock_held(input_: AsyncApplyInput) -> None:
    # Without the lock, two runs could both submit the statement.
    if migrate_lock_disabled() and not async_without_lock_accepted():
        msg = (
            f"Async migration step {input_.operation_type} (statement "
            f"{input_.statement_index + 1} of {input_.migration_name}) was not submitted: "
            "CHKIT_MIGRATE_LOCK is off, so this run holds no migrate lock, and two runs "
            "without the lock could both submit it. The statements before it are "
            "recorded. Unset CHKIT_MIGRATE_LOCK and run chkit migrate --apply again to "
            "submit it under the lock. When the lock cannot work on this target "
            "(migrate_lock_unverifiable) and no other migrate runs against it, set "
            "CHKIT_MIGRATE_ASYNC_WITHOUT_LOCK=1 to submit it without the lock."
        )
        raise MigrateError("async_needs_lock", msg)
    if not input_.lockless_bootstrap:
        return
    msg = (
        f"Async migration step {input_.operation_type} (statement "
        f"{input_.statement_index + 1} of {input_.migration_name}) was not submitted: "
        "this run holds no migrate lock, because the target database did not exist "
        "when it started, and two runs without the lock could both submit it. The "
        "statements before it are recorded. Run chkit migrate --apply again: the "
        "database exists now, so that run takes the migrate lock and submits the "
        "statement."
    )
    raise MigrateError("async_needs_lock", msg)


def _record_attempt(
    input_: AsyncApplyInput, base_state: MigrationRowState, attempt_query_id: str, started_at: str
) -> Callable[[BaseException], None]:
    journal_store = input_.journal_store
    # Marked as sent only once the server returned the prepared record.
    def attempt_record(last_error: str) -> OperationState:
        return OperationState(
            operation_index=input_.statement_index,
            operation_key=input_.operation_key,
            operation_type=input_.operation_type,
            query_id=attempt_query_id,
            status="started",
            started_at=started_at,
            finished_at=None,
            last_error=last_error,
            fingerprint=input_.fingerprint,
            attempt_fenced=True,
        )

    def write_attempt(last_error: str) -> None:
        journal_store.write_migration_state(
            upsert_operation(
                base_state, attempt_record(last_error), iso_without_zone(datetime.now(tz=UTC))
            )
        )

    write_attempt(PREPARED_RECORD_MARKER)
    _assert_attempt_stored(input_, attempt_query_id, PREPARED_RECORD_MARKER)
    write_attempt(ATTEMPT_RECORD_MARKER)

    def back_to_prepared(error: BaseException) -> None:
        # Never sent: back to prepared, so a re-run runs it without an abandon.
        try:
            with as_cleanup():
                write_attempt(PREPARED_RECORD_MARKER)
        except Exception as revert_error:
            raise RuntimeError(
                _not_reverted_message(error, revert_error, input_.migration_name)
            ) from error

    try:
        _assert_attempt_stored(input_, attempt_query_id, ATTEMPT_RECORD_MARKER)
    except BaseException as error:
        back_to_prepared(error)
        raise
    return back_to_prepared


def _attach(
    input_: AsyncApplyInput,
    initial_state: MigrationRowState | None,
    prior_op: OperationState | None,
    query_id: str,
    recorded: RecordedAttempt,
) -> AsyncApplyResult:
    # Only a fenced id names one attempt; another can match an older QueryFinish.
    if recorded.after_time is None or prior_op is None:
        reason = recorded.reason
        msg = (
            f"Async migration step {input_.operation_type} (statement "
            f"{input_.statement_index + 1} of {input_.migration_name}, query_id "
            f"{query_id}) is still running on the server, {reason}. Nothing was "
            f"submitted and no before-retry SQL ran. {stop_running_advice(query_id)}"
        )
        raise MigrateError("async_outcome_unknown", msg)
    input_.log(
        f"  {input_.operation_type}: query_id={query_id} already running on "
        f"server — attaching to in-flight query"
    )
    return _poll_until_terminal(
        input_=input_,
        migration_state=initial_state,
        query_id=query_id,
        poll_after_time=recorded.after_time,
        submission=None,
        fingerprint=input_.fingerprint,
        started_at=prior_op.started_at,
    )


def _execute_before_retry(input_: AsyncApplyInput, before_retry: str) -> None:
    input_.log(f"  {input_.operation_type}: running before-retry SQL")
    if input_.query_tracker is not None:
        input_.query_tracker.command(
            QueryContext(
                input_.migration_name, input_.statement_index, input_.sql, before_retry,
            ),
            "compensation", before_retry, input_.settings,
        )
    else:
        input_.client.execute(before_retry, settings=input_.settings)


def _poll_until_terminal(
    *,
    input_: AsyncApplyInput,
    migration_state: MigrationRowState | None,
    query_id: str,
    poll_after_time: str,
    submission: _Submission | None,
    started_at: str,
    fingerprint: str,
    back_to_prepared: Callable[[BaseException], None] | None = None,
) -> AsyncApplyResult:
    try:
        result = _poll(
            input_=input_,
            migration_state=migration_state,
            query_id=query_id,
            poll_after_time=poll_after_time,
            submission=submission,
            started_at=started_at,
            fingerprint=fingerprint,
            back_to_prepared=back_to_prepared,
        )
    except Exception:
        # The submit request may never settle.
        if submission is not None and not submission.abandoned:
            submission.wait()
        raise
    except BaseException:
        if submission is not None:
            submission.abandon()
        raise
    if submission is not None and not submission.abandoned:
        submission.wait()
    return result


def _poll(  # noqa: PLR0912, PLR0915 - one branch per poll outcome, as in TS
    *,
    input_: AsyncApplyInput,
    migration_state: MigrationRowState | None,
    query_id: str,
    poll_after_time: str,
    submission: _Submission | None,
    started_at: str,
    fingerprint: str,
    back_to_prepared: Callable[[BaseException], None] | None,
) -> AsyncApplyResult:
    poll_started_at = time.monotonic()
    transient_errors = 0
    unknown_polls = 0
    seen_on_server = False

    first_waits = list(_FIRST_INTERVAL_WAITS) if input_.poll_interval_seconds > 0 else []
    while True:
        share = first_waits.pop(0) if first_waits else 1
        early = len(first_waits) > 0
        time.sleep(input_.poll_interval_seconds * share)
        not_sent = submission.error if submission is not None else None
        if (
            submission is not None
            and isinstance(not_sent, SubmitNotSentError)
            and not seen_on_server
            and back_to_prepared is not None
        ):
            submission.abandon()
            back_to_prepared(not_sent)
            msg = (
                f"Async migration step {input_.operation_type} (query_id {query_id}) was "
                "not sent: the submit request never reached ClickHouse "
                f"({_describe_error(not_sent)}), so it was not submitted. Re-run "
                "`chkit migrate --apply`: an attempt that was never sent runs again."
            )
            raise RuntimeError(msg) from not_sent
        try:
            status = input_.client.query_status(
                query_id, after_time=poll_after_time, include_before_start=True
            )
            transient_errors = 0
        except Exception as poll_error:
            if early:
                # A gateway can hold each failing poll for minutes.
                first_waits.clear()
                debug(
                    "migrate:async",
                    f"{input_.migration_name}#{input_.statement_index} early poll failed: "
                    f"{_describe_error(poll_error)}",
                )
                continue
            transient_errors += 1
            unknown_polls = 0
            elapsed_sec = int(time.monotonic() - poll_started_at)
            if transient_errors > MAX_TRANSIENT_POLL_ERRORS:
                raise _stop_without_outcome(
                    input_,
                    query_id,
                    submission,
                    f"polling failed {transient_errors}\u00d7 in a row "
                    f"({_describe_error(poll_error)})",
                ) from poll_error
            input_.log(
                f"  {input_.operation_type}: poll request failed "
                f"({_describe_error(poll_error)}) — load may still be running, "
                f"retrying (elapsed {elapsed_sec}s)"
            )
            continue

        elapsed_sec = int(time.monotonic() - poll_started_at)
        base_state = migration_state or fresh_migration_state(
            input_.migration_name, input_.migration_checksum
        )

        # A submit error says nothing about the outcome: only the server's record decides it.
        if not early:
            unknown_polls = unknown_polls + 1 if status.status == "unknown" else 0
        if unknown_polls >= MAX_UNKNOWN_POLLS:
            try:
                status = _final_outcome_check(
                    input_.client, query_id, input_.operation_type, poll_after_time
                )
            except Exception as error:
                cause = error.__cause__ or error
                raise _stop_without_outcome(
                    input_,
                    query_id,
                    submission,
                    f"the final check of every replica failed ({_describe_error(cause)})",
                ) from error
            if status.status == "unknown":
                raise _stop_without_outcome(
                    input_,
                    query_id,
                    submission,
                    "polling found it neither running nor in system.query_log "
                    f"{unknown_polls}\u00d7 in a row",
                )
            unknown_polls = 0
        if status.status != "unknown":
            seen_on_server = True
        if early and status.status in ("unknown", "running"):
            continue

        if status.status == "finished":
            finished_op = OperationState(
                operation_index=input_.statement_index,
                operation_key=input_.operation_key,
                operation_type=input_.operation_type,
                query_id=query_id,
                status="completed",
                started_at=started_at,
                finished_at=iso_without_zone(datetime.now(tz=UTC)),
                last_error="",
                fingerprint=fingerprint,
            )
            # A proxy holding the submit's response must not keep the run or its lock.
            try:
                input_.journal_store.write_migration_state(
                    upsert_operation(
                        base_state,
                        finished_op,
                        iso_without_zone(datetime.now(tz=UTC)),
                    )
                )
            finally:
                if submission is not None:
                    submission.abandon()
            finished_sec = js_number_to_string(
                js_math_round(float(status.duration_ms or 0) / 1000)
            )
            input_.log(
                f"  {input_.operation_type}: finished — "
                f"written={_format_rows(status.written_rows)} "
                f"({_format_bytes(status.written_bytes)}) in {finished_sec}s"
            )
            return AsyncApplyResult(kind="completed", operation=finished_op)

        if status.status == "failed":
            # A statement that failed while it ran can have applied writes: keep its record.
            if not status.before_start or not rejection_runs_nothing(input_.sql):
                if submission is not None:
                    submission.abandon()
                raise _failed_while_running_error(
                    input_,
                    query_id,
                    status.error or "<unknown>",
                    before_start=bool(status.before_start),
                )
            failed_op = OperationState(
                operation_index=input_.statement_index,
                operation_key=input_.operation_key,
                operation_type=input_.operation_type,
                query_id=query_id,
                status="failed",
                started_at=started_at,
                finished_at=iso_without_zone(datetime.now(tz=UTC)),
                last_error=status.error or "<unknown>",
                fingerprint=fingerprint,
                attempt_fenced=True,
            )
            try:
                input_.journal_store.write_migration_state(
                    upsert_operation(
                        base_state,
                        failed_op,
                        iso_without_zone(datetime.now(tz=UTC)),
                    )
                )
            finally:
                if submission is not None:
                    submission.abandon()
            msg = (
                f"Async migration step {input_.operation_type} failed "
                f"(query_id {query_id}): {status.error or '<unknown>'}"
            )
            raise RuntimeError(msg)

        if status.status == "running":
            input_.log(_progress_line(input_.operation_type, status, elapsed_sec))
            continue

        input_.log(
            f"  {input_.operation_type}: status unknown — still polling "
            f"(elapsed {elapsed_sec}s)"
        )


def _accept_changed_checksum(
    state: MigrationRowState | None,
    migration_name: str,
    migration_checksum: str,
) -> MigrationRowState | None:
    if (
        state is None
        or state.migration_completed
        or state.checksum == migration_checksum
    ):
        return state
    if has_statement_progress(state):
        raise in_progress_checksum_mismatch_error(
            migration=migration_name,
            journal_checksum=state.checksum,
            file_checksum=migration_checksum,
            is_async=True,
        )
    return state.model_copy(update={"checksum": migration_checksum})


def _stop_without_outcome(
    input_: AsyncApplyInput, query_id: str, submission: _Submission | None, reason: str
) -> MigrateError:
    submit_error = submission.error if submission is not None else None
    if submission is not None:
        submission.abandon()
    submit_tail = (
        f", and the submit request failed ({_describe_error(submit_error)})"
        if submit_error is not None
        else ""
    )
    return outcome_unknown_error(
        input_.operation_type,
        input_.statement_index,
        input_.migration_name,
        query_id,
        f"{reason}{submit_tail}",
    )


def _final_outcome_check(
    client: ClickHouseClient, query_id: str, operation_type: str, after_time: str
) -> QueryStatus:
    status = _check_in_flight(client, query_id, operation_type, after_time)
    if status.status != "unknown":
        return status
    return _recheck_through_flush(client, query_id, operation_type, after_time)


def _recheck_through_flush(
    client: ClickHouseClient, query_id: str, operation_type: str, after_time: str
) -> QueryStatus:
    status = QueryStatus(status="unknown")
    for _ in range(QUERY_LOG_FLUSH_RECHECKS):
        time.sleep(QUERY_LOG_FLUSH_RECHECK_INTERVAL_SECONDS)
        status = _check_in_flight(client, query_id, operation_type, after_time)
        if status.status != "unknown":
            break
    return status


def _check_in_flight(
    client: ClickHouseClient,
    query_id: str,
    operation_type: str,
    attempt_after_time: str | None,
) -> QueryStatus:
    # Must cover every replica: a retry can TRUNCATE and resubmit under a running attempt.
    try:
        if attempt_after_time is None:
            return client.query_status(query_id, every_replica=True, running_only=True)
        return client.query_status(
            query_id,
            every_replica=True,
            after_time=attempt_after_time,
            include_before_start=True,
        )
    except Exception as error:
        if attempt_after_time is not None and _QUERY_LOG_ACCESS_DENIED.search(
            _describe_error(error)
        ):
            msg = (
                f"Async migration step {operation_type} (query_id {query_id}): the "
                "ClickHouse user cannot read system.query_log, which tells whether the "
                f"previous attempt finished ({_describe_error(error)}). Nothing was "
                "resubmitted and no before-retry SQL ran. Grant SELECT ON "
                "system.query_log to the user; until then a re-run of `chkit migrate "
                "--apply` stops here too."
            )
            raise MigrateError("async_outcome_unknown", msg) from error
        msg = (
            f"Async migration step {operation_type} (query_id {query_id}): could "
            f"not check whether a previous attempt is still running "
            f"({_describe_error(error)}). Nothing was resubmitted and no "
            f"before-retry SQL ran — re-run `chkit migrate --apply`."
        )
        if attempt_after_time is None:
            raise RuntimeError(msg) from error
        raise MigrateError("async_outcome_unknown", msg) from error


def _record_finished_attempt(
    input_: AsyncApplyInput,
    state: MigrationRowState,
    op: OperationState,
    status: QueryStatus,
) -> AsyncApplyResult:
    finished_op = op.model_copy(
        update={
            "status": "completed",
            "finished_at": iso_without_zone(datetime.now(tz=UTC)),
            "last_error": "",
        }
    )
    input_.journal_store.write_migration_state(
        upsert_operation(state, finished_op, iso_without_zone(datetime.now(tz=UTC)))
    )
    finished_sec = js_number_to_string(js_math_round(float(status.duration_ms or 0) / 1000))
    input_.log(
        f"  {input_.operation_type}: previous attempt of query_id={op.query_id} "
        f"finished on the server — written={_format_rows(status.written_rows)} "
        f"({_format_bytes(status.written_bytes)}) in {finished_sec}s, "
        f"recording it as completed"
    )
    return AsyncApplyResult(kind="completed", operation=finished_op)


def _journal_attempt_failed(
    journal_store: JournalStore,
    state: MigrationRowState,
    op: OperationState,
    last_error: str,
) -> None:
    journal_store.write_migration_state(
        upsert_operation(
            state,
            op.model_copy(
                update={
                    "status": "failed",
                    "finished_at": iso_without_zone(datetime.now(tz=UTC)),
                    "last_error": last_error,
                }
            ),
            iso_without_zone(datetime.now(tz=UTC)),
        )
    )


RecordedAttemptKind = Literal["running", "finished", "failed", "unknown", "unsent", "ended"]


@dataclass(frozen=True, slots=True)
class RecordedAttempt:
    # ``ended``: no attempt to resolve. ``unknown``: it may have run.
    kind: RecordedAttemptKind
    after_time: str | None = None
    reason: str = ""
    status: QueryStatus | None = None
    error: str = ""


KnownOutcome = tuple[OperationState, RecordedAttempt]


def reusable_outcome(
    known: KnownOutcome | None, op: OperationState | None, fingerprint: str
) -> RecordedAttempt | None:
    # Only an outcome that query_log settled can stand for a new lookup.
    if known is None or op is None or known[1].kind == "ended":
        return None
    recorded_op, recorded = known
    same = (
        recorded_op.query_id == op.query_id
        and recorded_op.status == op.status
        and recorded_op.last_error == op.last_error
        and recorded_op.fingerprint == fingerprint
    )
    return recorded if same else None


_NO_ENTRY_REASON = (
    "system.query_log has no entry for its query id (query logging is off for the user, "
    "query_log is flushed later than chkit waits, or the run stopped before it submitted "
    "the statement)"
)
_UNFENCED_REASON = (
    "an earlier chkit release recorded it, or the journal could not store the record's "
    "fence (it has no operation_fingerprints column), so its query id may name earlier "
    "attempts too"
)
_UNVERIFIED_FAILURE_REASON = (
    "the journal records it as failed, but not from a rejection the server recorded before "
    "it started (an earlier chkit release recorded it, it failed while it ran, or a run lost "
    "its submit response), so some of its writes may have been applied"
)
_WHILE_PROCESSING_REASON = (
    "the server reports it failed while it ran (ExceptionWhileProcessing), and a statement "
    "that fails while it runs can leave some of its writes applied (parts of an INSERT ... "
    "SELECT, a DDL that ran on some hosts)"
)
BEFORE_START_EFFECTS_REASON = (
    "the server reports it was rejected before it started (ExceptionBeforeStart), but a "
    "statement other than a SELECT or an INSERT can apply effects before that (an ALTER's "
    "mutation keeps running in system.mutations, or applied to some partitions before one "
    "failed)"
)
_STALE_PREPARED_REASON = (
    "the journal records it as prepared, not sent, but chkit cannot read every copy of the "
    "journal to rule out a newer record of it (one that may have been sent)"
)
_OTHER_SQL_REASON = (
    "it ran other SQL than the statement now has (an edit, or a plugin's onBeforeApply "
    "rewrite)"
)
_NOT_RECORDED_RUNNING = (
    "but its query id was not recorded by this chkit release for that attempt alone, so "
    "chkit cannot tell its outcome from system.query_log once it ends"
)
_FAILED_RUNNING = (
    "but the journal records that attempt as failed, so chkit does not attach to it, and "
    "the next chkit migrate --apply runs the statement again (after its before-retry SQL, "
    "when it has one)"
)
# Must match the text migrate_abandon.py writes.
_ABANDONED_PREFIX = "abandoned via chkit migrate --abandon (was "


def resolve_recorded_attempt(  # noqa: PLR0911, PLR0912 - one return per outcome, as in TS
    client: ClickHouseClient,
    *,
    journal_store: JournalStore,
    migration_name: str,
    op: OperationState | None,
    fingerprint: str,
    sql: str | None,
    query_id: str,
    operation_type: str,
    log: Callable[[str], None],
) -> RecordedAttempt:
    # Without a fence, a started attempt that no longer runs may have finished.
    recorded = op is not None and op.query_id != ""
    other_sql = op is not None and op.fingerprint not in ("", fingerprint)
    prepared = (
        recorded
        and op is not None
        and op.status == "started"
        and op.last_error == PREPARED_RECORD_MARKER
    )
    fenced = (
        recorded and op is not None and op.status == "started" and op.attempt_fenced
    ) and not prepared
    after_time = (
        _query_log_lower_bound(_journal_time_ms(op.started_at))
        if (fenced or prepared) and op is not None
        else None
    )
    status = _check_in_flight(client, query_id, operation_type, after_time)
    if after_time is not None and status.status == "unknown":
        log(
            f"  {operation_type}: previous attempt of query_id={query_id} is not "
            "running and has no outcome in system.query_log yet — checking again while "
            "query_log is flushed"
        )
        status = _recheck_through_flush(client, query_id, operation_type, after_time)
    if status.status == "running":
        if other_sql:
            # An attempt with other SQL must not finish as this statement.
            msg = (
                f"Async migration step {operation_type} (query_id {query_id}): an "
                "earlier attempt with different SQL is still running on the server. "
                f"{stop_running_advice(query_id)}"
            )
            raise RuntimeError(msg)
        reason = (
            _FAILED_RUNNING if op is not None and op.status == "failed" else _NOT_RECORDED_RUNNING
        )
        return RecordedAttempt(kind="running", after_time=after_time, reason=reason)
    if op is not None and after_time is not None:
        if status.status == "finished":
            if other_sql:
                return RecordedAttempt(kind="unknown", reason=_OTHER_SQL_REASON)
            return RecordedAttempt(kind="finished", status=status)
        if status.status == "failed":
            if not status.before_start:
                return RecordedAttempt(kind="unknown", reason=_WHILE_PROCESSING_REASON)
            if sql is not None and rejection_runs_nothing(sql):
                return RecordedAttempt(kind="failed", error=status.error or "<unknown>")
            return RecordedAttempt(kind="unknown", reason=BEFORE_START_EFFECTS_REASON)
        if not prepared:
            return RecordedAttempt(kind="unknown", reason=_NO_ENTRY_REASON)
        if _prepared_is_current(journal_store, migration_name, op):
            return RecordedAttempt(kind="unsent")
        return RecordedAttempt(kind="unknown", reason=_STALE_PREPARED_REASON)
    if not recorded or op is None or op.status == "completed":
        return RecordedAttempt(kind="ended")
    if op.status == "started":
        return RecordedAttempt(kind="unknown", reason=_UNFENCED_REASON)
    if op.attempt_fenced or op.last_error.startswith(_ABANDONED_PREFIX):
        return RecordedAttempt(kind="ended")
    return RecordedAttempt(kind="unknown", reason=_UNVERIFIED_FAILURE_REASON)


def _prepared_is_current(
    journal_store: JournalStore, migration_name: str, op: OperationState
) -> bool:
    # One replica can return a prepared row that another has superseded.
    try:
        read = journal_store.read_operation_on_every_copy(migration_name, op.operation_index)
    except Exception:
        return False
    if not read.covered:
        return False
    current = read.op
    return (
        current is not None
        and current.status == "started"
        and current.query_id == op.query_id
        and current.last_error == PREPARED_RECORD_MARKER
    )


def finished_record_of(op: OperationState) -> OperationState:
    return op.model_copy(
        update={
            "status": "completed",
            "finished_at": iso_without_zone(datetime.now(tz=UTC)),
            "last_error": "",
        }
    )


# A read can land on a replica that has not got the write yet.
_STORED_ATTEMPT_READS = 5
_STORED_ATTEMPT_READ_INTERVAL_SECONDS = 1.0


def _assert_attempt_stored(input_: AsyncApplyInput, query_id: str, last_error: str) -> None:
    # Only the journal knows the random id: never submit before it is stored.
    stored: OperationState | None = None
    read_error: Exception | None = None
    for read in range(_STORED_ATTEMPT_READS):
        if read > 0:
            time.sleep(_STORED_ATTEMPT_READ_INTERVAL_SECONDS)
        try:
            stored = input_.journal_store.read_stored_operation(
                input_.migration_name, input_.statement_index
            )
            read_error = None
        except Exception as error:
            read_error = error
            continue
        if (
            stored is not None
            and stored.status == "started"
            and stored.query_id == query_id
            and stored.fingerprint == input_.fingerprint
            and stored.last_error == last_error
            and stored.attempt_fenced
        ):
            return
    prefix = f"Async migration step {input_.operation_type} (query_id {query_id})"
    if stored is not None and stored.query_id == query_id and not stored.attempt_fenced:
        msg = (
            f"{prefix}: the journal stored the attempt without its fence, because it has no "
            "operation_fingerprints column, so it was not submitted and stays prepared. An "
            "earlier chkit release could resume an attempt stored that way and run its "
            "before-retry SQL without recording it, which loses rows. Add the column with a "
            "user that can alter the journal (ALTER TABLE <database>."
            f"{resolve_journal_table_name()} ADD COLUMN IF NOT EXISTS operation_fingerprints "
            "Array(String) DEFAULT [] ON every replica, or any chkit migrate --apply by that "
            "user), then run chkit migrate --apply again: it submits the statement, and the "
            "statements that completed stay completed."
        )
        raise MigrateError("async_attempt_unfenced", msg)
    tail = f" ({_describe_error(read_error)})" if read_error is not None else ""
    msg = (
        f"{prefix}: the journal did not return the attempt's record{tail}, so it was not "
        "submitted. Re-run `chkit migrate --apply`: an attempt that was never sent runs again."
    )
    raise RuntimeError(msg) from read_error


def _not_reverted_message(
    error: BaseException, revert_error: BaseException, migration_name: str
) -> str:
    return (
        f"{_describe_error(error)}. The attempt was never sent, but chkit could not put its "
        f"record back to prepared ({_describe_error(revert_error)}), so the next chkit "
        "migrate --apply stops with async_outcome_unknown: run chkit migrate --apply "
        f"--abandon {migration_name} to run it again."
    )


def stop_running_advice(query_id: str) -> str:
    # A killed statement can still have applied effects.
    return (
        f"Wait for it to finish, or stop it with KILL QUERY WHERE query_id = '{query_id}'. "
        "A stopped statement can still have applied effects (an ALTER's mutation keeps "
        "running, see system.mutations), so check what it applied and reconcile before you "
        "run chkit migrate --apply again: until its outcome is known, migrate stops with "
        "async_outcome_unknown."
    )


def _failed_while_running_error(
    input_: AsyncApplyInput, query_id: str, error: str, *, before_start: bool
) -> MigrateError:
    what = (
        f"was rejected before it started (ExceptionBeforeStart): {error}. A statement other "
        "than a SELECT or an INSERT can apply effects before that (an ALTER's mutation keeps "
        "running in system.mutations, or applied to some partitions before one failed)"
        if before_start
        else f"failed while it ran: {error}. A statement that fails while it runs can leave "
        "some of its writes applied (parts of an INSERT ... SELECT, a DDL that ran on some "
        "hosts)"
    )
    msg = (
        f"Async migration step {input_.operation_type} (statement "
        f"{input_.statement_index + 1} of {input_.migration_name}, query_id {query_id}) "
        f"{what}, so chkit does not run it, or its before-retry SQL, again. Check in "
        f"ClickHouse what the statement applied. {_record_outcome_advice(input_.migration_name)}"
    )
    return MigrateError("async_outcome_unknown", msg)


def outcome_unknown_error(
    operation_type: str,
    statement_index: int,
    migration_name: str,
    query_id: str,
    reason: str,
) -> MigrateError:
    msg = (
        f"Async migration step {operation_type} (statement "
        f"{statement_index + 1} of {migration_name}, query_id {query_id}): "
        "the journal records an attempt of it and no replica runs it, but chkit cannot "
        f"tell whether it finished: {reason}. Nothing was submitted and no before-retry SQL "
        "ran. Check in ClickHouse whether the statement's rows reached its target. "
        f"{_record_outcome_advice(migration_name)}"
    )
    return MigrateError("async_outcome_unknown", msg)


def _record_outcome_advice(migration_name: str) -> str:
    return (
        f"Then record what you found: chkit migrate --apply --mark-applied {migration_name} "
        "if it applied all of its writes, or chkit migrate --apply --mark-not-applied "
        f"{migration_name} once nothing it applied is left (its before-retry SQL runs before "
        "it is submitted again), and apply again; the statements recorded as completed do "
        f"not run again. Or reconcile every statement of {migration_name} that already ran "
        f"and run chkit migrate --apply --abandon {migration_name}, which runs the migration "
        "again from statement 1."
    )


def _journal_time(value: str) -> datetime:
    # The journal returns DateTime64 in UTC, without a zone.
    parsed = datetime.fromisoformat(value.strip().replace(" ", "T"))
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed


def _journal_time_ms(value: str) -> int:
    return (_journal_time(value) - _EPOCH) // timedelta(milliseconds=1)


def _query_log_lower_bound(started_ms: int) -> str:
    return _iso_bound(started_ms - QUERY_LOG_MARGIN_MS)


def _iso_bound(bound_ms: int) -> str:
    return (
        datetime.fromtimestamp(bound_ms / 1000, tz=UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _read_server_state(client: ClickHouseClient) -> tuple[int, str]:
    rows = client.query(
        "SELECT toUnixTimestamp64Milli(now64(3)) AS now_ms, currentDatabase() AS database"
    ).rows
    msg = "Could not read the ClickHouse server time and database for an async statement."
    try:
        now_ms = int(rows[0]["now_ms"])
        database = rows[0]["database"]
    except (IndexError, KeyError, TypeError, ValueError) as error:
        raise RuntimeError(msg) from error
    if not isinstance(database, str) or database == "":
        raise RuntimeError(msg)
    return now_ms, database
