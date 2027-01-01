from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from chkit import __version__
from chkit.cli.commands.migrate_async_apply import (
    AsyncApplyInput,
    KnownOutcome,
    apply_async_statement,
    finished_record_of,
    fresh_migration_state,
    iso_without_zone,
    outcome_unknown_error,
    resolve_recorded_attempt,
    reusable_outcome,
    stop_running_advice,
    upsert_operation,
)
from chkit.cli.commands.migrate_errors import (
    MigrateError,
    PendingNonSelectBarrier,
    in_progress_checksum_mismatch_error,
    non_select_barrier_error,
    recorded_statements_changed_error,
    statement_split_changed_error,
)
from chkit.cli.commands.migrate_interrupt import as_cleanup, deferred_interrupt
from chkit.cli.commands.migrate_query_intents import QueryContext, QueryTracker
from chkit.cli.commands.migrate_recovery import (
    RetryEditMismatch,
    StatementIdentity,
    assert_completed_statement,
    has_statement_progress,
    rebase_in_progress_state,
    recorded_statement_mismatches,
    retry_mismatch_error,
    split_changed_statements,
    statement_identities,
    statement_identity,
    verify_retry_edit,
)
from chkit.cli.commands.migrate_retry import RetryResume
from chkit.cli.journal_store import (
    JournalStore,
    MigrationRowState,
    OperationState,
    OperationStatus,
    resolve_journal_table_name,
)
from chkit.cli.migration_store import MigrationJournalEntry, checksum_sql
from chkit.cli.plugin_runtime import PluginRuntime
from chkit.cli.safety_markers import (
    MigrationOperationSummary,
    extract_migration_operation_summaries,
    extract_statement_operations,
    find_non_select_barriers,
)
from chkit.cli.table_scope import TableScope
from chkit.clickhouse.async_insert_guard import assert_no_fire_and_forget_async_inserts
from chkit.clickhouse.client import ClickHouseClient, clickhouse_error_message
from chkit.clickhouse.ddl_propagation import (
    parse_exchange_tables,
    wait_for_ddl_propagation,
    wait_for_exchange,
)
from chkit.clickhouse.insert_barrier import wait_for_insert_barrier
from chkit.clickhouse.view_outputs import assert_view_outputs_in_target
from chkit.core.model import ChxResolvedConfig
from chkit.core.sql_fingerprint import statement_fingerprint
from chkit.core.sql_lexer import JS_WHITESPACE_RUN, js_trim
from chkit.core.sql_splitter import (
    extract_executable_statements,
    extract_legacy_executable_statements,
)
from chkit.plugins import ChxOnAfterApplyContext, ChxOnBeforeApplyContext

_CUTOVER_START_KEY = re.compile(r"^table:([^.]+)\.(.+):cutover:start$")

# Stored in the journal and matched by re-runs, so the text must not change.
PROPAGATION_WAIT_PENDING = "executed; waiting for the change to reach every replica"


@dataclass(frozen=True, slots=True)
class ApplyMigrationInput:
    client: ClickHouseClient
    journal_store: JournalStore
    plugin_runtime: PluginRuntime
    config: ChxResolvedConfig
    table_scope: TableScope
    migrations_dir: Path
    file: str
    retry: RetryResume | None
    log: Callable[[str], None]
    settings: dict[str, str] | None = None
    flags: dict[str, Any] = field(default_factory=dict)
    query_tracker: QueryTracker | None = None
    lockless_bootstrap: bool = False


class StatementError(RuntimeError):
    pass


def apply_migration(input_: ApplyMigrationInput) -> MigrationJournalEntry:  # noqa: PLR0912, PLR0915
    file = input_.file
    journal_store = input_.journal_store
    sql = (input_.migrations_dir / file).read_text(encoding="utf-8")
    parsed_statements = extract_executable_statements(sql)
    operation_summaries = extract_statement_operations(sql)

    statements = list(
        input_.plugin_runtime.run_on_before_apply(
            ChxOnBeforeApplyContext(
                command="migrate",
                config=input_.config,
                table_scope=input_.table_scope,
                flags=input_.flags,
                migration=file,
                sql=sql,
                statements=parsed_statements,
            )
        )
    )
    # A plugin may have rewritten the statements since migrate checked them.
    barriers = non_select_barriers(file, statements, operation_summaries)
    if barriers:
        raise non_select_barrier_error(barriers)

    migration_checksum = checksum_sql(sql)
    fingerprints = [statement_fingerprint(statement) for statement in statements]
    sql_by_fingerprint = dict(zip(fingerprints, statements, strict=True))

    initial_state = journal_store.read_migration_state(file)
    # Older releases split `//` and `#` comments differently, so their positions may not hold.
    if (
        initial_state is not None
        and not initial_state.migration_completed
        and initial_state.chkit_version != __version__
    ):
        changed = split_changed_statements(
            initial_state.operations,
            legacy=extract_legacy_executable_statements(sql),
            current=parsed_statements,
            positions_kept=statements == parsed_statements,
        )
        if changed:
            raise statement_split_changed_error(
                migration=file,
                statements=changed,
                recorded_by=initial_state.chkit_version,
                cli_version=__version__,
            )
    # A statement a plugin dropped is not visited below, but its attempt may still be running.
    if (
        initial_state is not None
        and not initial_state.migration_completed
        and initial_state.checksum == migration_checksum
    ):
        omitted = [
            op for op in initial_state.operations if op.operation_index >= len(statements)
        ]
        if omitted:
            _assert_recorded_attempts_resolved(
                input_.client,
                journal_store,
                file=file,
                state=initial_state.model_copy(update={"operations": omitted}),
                rebased=initial_state,
                sql_by_fingerprint=sql_by_fingerprint,
                log=input_.log,
            )
    # Positions do not hold when the split or a plugin's on_before_apply changed since.
    if (
        initial_state is not None
        and not initial_state.migration_completed
        and initial_state.checksum == migration_checksum
    ):
        mismatched = recorded_statement_mismatches(initial_state.operations, fingerprints)
        if mismatched:
            raise recorded_statements_changed_error(
                migration=file,
                statements=mismatched,
                recorded_by=initial_state.chkit_version,
                cli_version=__version__,
            )
    edit_resolved: dict[int, KnownOutcome] = {}
    if (
        initial_state is not None
        and not initial_state.migration_completed
        and initial_state.checksum != migration_checksum
    ):
        edit_resolved = _accept_edited_migration(
            client=input_.client,
            file=file,
            state=initial_state,
            checksum=migration_checksum,
            identities=statement_identities(
                operation_summaries, fingerprints, extract_migration_operation_summaries(sql)
            ),
            sql_by_fingerprint=sql_by_fingerprint,
            retry=input_.retry,
            journal_store=journal_store,
            log=input_.log,
        )

    # Fail before any statement runs: no async attempt may be submitted without a fence.
    if any(
        operation is not None and operation.mode == "async" for operation in operation_summaries
    ) and not journal_store.stores_attempt_fences():
        raise _unfenced_journal_error(file)

    total = len(statements)
    for index, statement in enumerate(statements):
        operation = operation_summaries[index] if index < len(operation_summaries) else None
        if operation is not None and operation.mode == "async":
            try:
                apply_async_statement(
                    AsyncApplyInput(
                        client=input_.client,
                        journal_store=journal_store,
                        sql=statement,
                        migration_name=file,
                        migration_checksum=migration_checksum,
                        statement_index=index,
                        operation_type=operation.type,
                        operation_key=operation.key,
                        fingerprint=fingerprints[index],
                        before_retry=operation.before_retry,
                        log=input_.log,
                        settings=input_.settings,
                        query_tracker=input_.query_tracker,
                        lockless_bootstrap=input_.lockless_bootstrap,
                        known=edit_resolved.get(index),
                    )
                )
            except Exception as error:
                wrapped = statement_error(
                    file=file, index=index, total=total, statement=statement, error=error
                )
                if isinstance(error, MigrateError) and error.code in _ASYNC_STOP_CODES:
                    raise MigrateError(error.code, str(wrapped)) from error
                raise wrapped from error
            continue
        # Re-read each iteration so async ops written above are kept.
        state_before = journal_store.read_migration_state(file)
        cluster = input_.config.clickhouse.cluster if input_.config.clickhouse else None
        identity = statement_identity(operation_summaries, index)
        fingerprint = fingerprints[index]
        if state_before is not None and _operation_is_completed(state_before, index):
            assert_completed_statement(
                state_before,
                migration=file,
                index=index,
                fingerprint=fingerprint,
                cli_version=__version__,
            )
            if _propagation_wait_pending(state_before, index):
                _complete_propagation(
                    input_,
                    fallback_state=state_before,
                    index=index,
                    identity=identity,
                    fingerprint=fingerprint,
                    operation=operation,
                    statement=statement,
                    cluster=cluster,
                )
            continue
        prior_attempt = (
            next((op for op in state_before.operations if op.operation_index == index), None)
            if state_before is not None
            else None
        )
        resolved = "run"
        if prior_attempt is not None and state_before is not None:
            resolved = _resolve_async_attempt_before_sync(
                input_.client,
                journal_store,
                file=file,
                state=state_before,
                op=prior_attempt,
                fingerprint=fingerprint,
                sql=statement,
                operation_type=identity.type,
                log=input_.log,
                known=edit_resolved.get(index),
            )
            if resolved == "completed":
                continue
        # An attempt that was never sent ran nothing: no before-retry SQL.
        if (
            prior_attempt is not None
            and operation is not None
            and operation.before_retry
            and resolved != "unsent"
        ):
            with deferred_interrupt():
                try:
                    _run_before_retry(
                        input_.client,
                        operation.type,
                        statement,
                        operation.before_retry,
                        cluster=cluster,
                        settings=input_.settings,
                        log=input_.log,
                        status=prior_attempt.status,
                        query_tracker=input_.query_tracker,
                        query_context=QueryContext(file, index, statement, operation.before_retry),
                    )
                except Exception as error:
                    raise statement_error(
                        file=file, index=index, total=total, statement=statement, error=error
                    ) from error
        if operation is not None and operation.type == "alter_materialized_view_modify_query":
            try:
                assert_view_outputs_in_target(input_.client, statement, input_.settings)
            except Exception as error:
                raise statement_error(
                    file=file, index=index, total=total, statement=statement, error=error
                ) from error
        swapped = (
            _swapped_tables(operation.type, operation.key, statement)
            if operation is not None
            else None
        )
        if swapped:
            try:
                assert_no_fire_and_forget_async_inserts(
                    input_.client, swapped, cluster=cluster, log=input_.log
                )
            except Exception as error:
                raise statement_error(
                    file=file, index=index, total=total, statement=statement, error=error
                ) from error
        base_state = state_before or fresh_migration_state(file, migration_checksum)
        journal_store.write_migration_state(
            upsert_operation(
                base_state,
                _sync_operation_state(index, identity, fingerprint, "started"),
                iso_without_zone(datetime.now(tz=UTC)),
            )
        )
        with deferred_interrupt():
            try:
                if operation is not None and operation.mode == "barrier":
                    wait_for_insert_barrier(
                        input_.client,
                        statement,
                        cluster=cluster,
                        settings=input_.settings,
                        log=input_.log,
                    )
                elif input_.query_tracker is not None:
                    input_.query_tracker.command(
                        QueryContext(
                            file, index, statement,
                            operation.before_retry if operation is not None else None,
                        ),
                        "forward", statement, input_.settings,
                    )
                else:
                    input_.client.execute(statement, settings=input_.settings)
            except Exception as error:
                with as_cleanup():
                    state_on_error = journal_store.read_migration_state(file) or base_state
                    journal_store.write_migration_state(
                        upsert_operation(
                            state_on_error,
                            _sync_operation_state(
                                index,
                                identity,
                                fingerprint,
                                "failed",
                                clickhouse_error_message(error),
                            ),
                            iso_without_zone(datetime.now(tz=UTC)),
                        )
                    )
                raise statement_error(
                    file=file, index=index, total=total, statement=statement, error=error
                ) from error
            # Before the propagation wait: a timeout must not make a re-run replay the statement.
            waits = _has_propagation_wait(operation)
            with as_cleanup():
                state_after = journal_store.read_migration_state(file) or base_state
                journal_store.write_migration_state(
                    upsert_operation(
                        state_after,
                        _sync_operation_state(
                            index,
                            identity,
                            fingerprint,
                            "completed",
                            PROPAGATION_WAIT_PENDING if waits else "",
                        ),
                        iso_without_zone(datetime.now(tz=UTC)),
                    )
                )
        if waits:
            _complete_propagation(
                input_,
                fallback_state=state_after,
                index=index,
                identity=identity,
                fingerprint=fingerprint,
                operation=operation,
                statement=statement,
                cluster=cluster,
            )

    # A `Z` suffix only parses with date_time_input_format=best_effort, not the default.
    entry = MigrationJournalEntry(
        name=file,
        applied_at=iso_without_zone(datetime.now(tz=UTC)),
        checksum=migration_checksum,
    )
    journal_store.append_entry(entry, chkit_version=__version__)
    input_.plugin_runtime.run_on_after_apply(
        ChxOnAfterApplyContext(
            command="migrate",
            config=input_.config,
            table_scope=input_.table_scope,
            flags=input_.flags,
            migration=file,
            statements=statements,
            applied_at=entry.applied_at,
        )
    )
    return entry


def preview_statement(sql: str, max_length: int = 120) -> str:
    one_line = js_trim(JS_WHITESPACE_RUN.sub(" ", sql))
    return f"{one_line[:max_length]}…" if len(one_line) > max_length else one_line


def non_select_barriers(
    migration: str,
    statements: Sequence[str],
    operations: Sequence[MigrationOperationSummary | None],
) -> list[PendingNonSelectBarrier]:
    return [
        PendingNonSelectBarrier(
            migration=migration,
            statement=barrier.index + 1,
            total=len(statements),
            operation=barrier.summary,
            preview=preview_statement(barrier.statement),
        )
        for barrier in find_non_select_barriers(statements, operations)
    ]


def statement_error(
    *, file: str, index: int, total: int, statement: str, error: BaseException
) -> StatementError:
    return StatementError(
        f"Migration {file} failed at statement {index + 1} of {total}:\n"
        f"  {preview_statement(statement)}\n"
        f"{clickhouse_error_message(error)}"
    )


def _propagation_wait_pending(state: MigrationRowState, index: int) -> bool:
    return any(
        op.operation_index == index
        and op.status == "completed"
        and op.last_error == PROPAGATION_WAIT_PENDING
        for op in state.operations
    )


def _has_propagation_wait(operation: MigrationOperationSummary | None) -> bool:
    return operation is not None and operation.mode != "barrier"


def _complete_propagation(
    input_: ApplyMigrationInput,
    *,
    fallback_state: MigrationRowState,
    index: int,
    identity: StatementIdentity,
    fingerprint: str,
    operation: MigrationOperationSummary | None,
    statement: str,
    cluster: str | None,
) -> None:
    _wait_for_propagation(input_.client, operation, statement, cluster, input_.log)
    state = input_.journal_store.read_migration_state(input_.file) or fallback_state
    input_.journal_store.write_migration_state(
        upsert_operation(
            state,
            _sync_operation_state(index, identity, fingerprint, "completed"),
            iso_without_zone(datetime.now(tz=UTC)),
        )
    )


def _wait_for_propagation(
    client: ClickHouseClient,
    operation: MigrationOperationSummary | None,
    statement: str,
    cluster: str | None,
    log: Callable[[str], None],
) -> None:
    if operation is None or operation.mode == "barrier":
        return
    if operation.type == "exchange_tables":
        # Later cutover steps would read a replica that still has the old names.
        wait_for_exchange(client, statement, cluster=cluster)
    else:
        wait_for_ddl_propagation(
            client,
            operation.type,
            operation.key,
            cluster=cluster,
            statement=statement,
            log=log,
        )


def _swapped_tables(
    operation_type: str, operation_key: str, statement: str
) -> list[tuple[str, str]] | None:
    # A swap drops a table's pending fire-and-forget async inserts.
    if operation_type == "exchange_tables":
        tables = parse_exchange_tables(statement)
        return list(tables) if tables is not None else None
    if operation_type != "cutover_validate":
        return None
    match = _CUTOVER_START_KEY.match(operation_key)
    if match is None:
        return None
    return [(match.group(1), match.group(2))]


def _run_before_retry(
    client: ClickHouseClient,
    operation_type: str,
    statement: str,
    before_retry: str,
    *,
    cluster: str | None,
    settings: dict[str, str] | None,
    log: Callable[[str], None],
    status: OperationStatus,
    query_tracker: QueryTracker | None = None,
    query_context: QueryContext | None = None,
) -> None:
    # A swap whose acknowledgement was lost may have run; exchanging again swaps back.
    if operation_type == "exchange_tables":
        wait_for_exchange(client, statement, cluster=cluster)
    attempt = "failed" if status == "failed" else "was interrupted"
    log(f"  {operation_type}: an earlier attempt {attempt} — running before-retry SQL")
    if query_tracker is not None and query_context is not None:
        query_tracker.command(query_context, "compensation", before_retry, settings)
    else:
        client.execute(before_retry, settings=settings)


def _accept_edited_migration(
    *,
    client: ClickHouseClient,
    file: str,
    state: MigrationRowState,
    checksum: str,
    identities: list[StatementIdentity],
    sql_by_fingerprint: dict[str, str],
    retry: RetryResume | None,
    journal_store: JournalStore,
    log: Callable[[str], None],
) -> dict[int, KnownOutcome]:
    # Re-keyed before anything runs, so a later failure resumes without --retry.
    retry_verified = (
        retry is not None
        and retry.previous_checksum == state.checksum
        and retry.checksum == checksum
    )
    if retry_verified:
        # --retry checked the file's statements; plugins may have changed them.
        check = verify_retry_edit(state.operations, identities)
        if isinstance(check, RetryEditMismatch):
            raise retry_mismatch_error(file, check)
    elif has_statement_progress(state):
        raise in_progress_checksum_mismatch_error(
            migration=file,
            journal_checksum=state.checksum,
            file_checksum=checksum,
            is_async=False,
        )
    else:
        log(
            f"{file} changed since its last failed attempt; no statement is recorded "
            "as completed, so it runs again from statement 1."
        )
    rebased = rebase_in_progress_state(
        state,
        checksum=checksum,
        identities=identities,
        applied_at=iso_without_zone(datetime.now(tz=UTC)),
    )
    resolved = _assert_recorded_attempts_resolved(
        client,
        journal_store,
        file=file,
        state=state,
        rebased=rebased,
        sql_by_fingerprint=sql_by_fingerprint,
        log=log,
    )
    journal_store.write_migration_state(rebased)
    return resolved


def _assert_recorded_attempts_resolved(
    client: ClickHouseClient,
    journal_store: JournalStore,
    *,
    file: str,
    state: MigrationRowState,
    rebased: MigrationRowState,
    sql_by_fingerprint: dict[str, str],
    log: Callable[[str], None],
) -> dict[int, KnownOutcome]:
    # A dropped record is the only trace of an attempt under a random id: resolve it first.
    resolved: dict[int, KnownOutcome] = {}
    for op in state.operations:
        if op.status == "completed" or op.query_id == "":
            continue
        recorded = resolve_recorded_attempt(
            client,
            journal_store=journal_store,
            migration_name=file,
            op=op,
            fingerprint=op.fingerprint,
            sql=sql_by_fingerprint.get(op.fingerprint) if op.fingerprint else None,
            query_id=op.query_id,
            operation_type=op.operation_type,
            log=log,
        )
        if recorded.kind == "running":
            raise _attempt_still_running_error(file, op)
        dropped = not any(kept is op for kept in rebased.operations)
        reason: str | None = None
        if recorded.kind == "unknown":
            reason = recorded.reason
        elif recorded.kind == "finished" and dropped:
            reason = (
                "it finished on the server, but the edit drops its record, so the edited "
                "statement would run again"
            )
        if reason is not None:
            raise outcome_unknown_error(
                op.operation_type, op.operation_index, file, op.query_id, reason
            )
        if not dropped:
            resolved[op.operation_index] = (op, recorded)
    return resolved


_ASYNC_STOP_CODES = frozenset(
    {"async_outcome_unknown", "async_attempt_unfenced", "async_needs_lock"}
)


def _unfenced_journal_error(file: str) -> MigrateError:
    table = resolve_journal_table_name()
    return MigrateError(
        "async_attempt_unfenced",
        f"Cannot apply {file}: it has async statements, and the journal {table} has no "
        "operation_fingerprints column, which records each async attempt's fence (#767). "
        "Nothing ran. Add the column with a user that can alter the journal: run chkit "
        f"migrate --apply as that user, or ALTER TABLE <database>.{table} ADD COLUMN IF NOT "
        "EXISTS operation_fingerprints Array(String) DEFAULT [] (ON CLUSTER in cluster "
        "mode), then apply again.",
    )


def _resolve_async_attempt_before_sync(
    client: ClickHouseClient,
    journal_store: JournalStore,
    *,
    file: str,
    state: MigrationRowState,
    op: OperationState,
    fingerprint: str,
    sql: str,
    operation_type: str,
    log: Callable[[str], None],
    known: KnownOutcome | None = None,
) -> str:
    # A running attempt keeps its record: its query id is the only way to find it later.
    if op.status == "completed" or op.query_id == "":
        return "run"
    recorded = reusable_outcome(known, op, fingerprint) or resolve_recorded_attempt(
        client,
        journal_store=journal_store,
        migration_name=file,
        op=op,
        fingerprint=fingerprint,
        sql=sql,
        query_id=op.query_id,
        operation_type=operation_type,
        log=log,
    )
    if recorded.kind == "running":
        raise _attempt_still_running_error(file, op)
    if recorded.kind == "unknown":
        raise outcome_unknown_error(
            operation_type, op.operation_index, file, op.query_id, recorded.reason
        )
    now = iso_without_zone(datetime.now(tz=UTC))
    if recorded.kind == "finished":
        journal_store.write_migration_state(upsert_operation(state, finished_record_of(op), now))
        log(
            f"  {operation_type}: earlier async attempt of query_id={op.query_id} finished "
            "on the server, recording it as completed"
        )
        return "completed"
    if recorded.kind == "failed":
        journal_store.write_migration_state(
            upsert_operation(
                state,
                op.model_copy(
                    update={"status": "failed", "finished_at": now, "last_error": recorded.error}
                ),
                now,
            )
        )
    if recorded.kind == "unsent":
        return "unsent"
    return "run"


def _attempt_still_running_error(file: str, op: OperationState) -> MigrateError:
    return MigrateError(
        "retry_mismatch",
        f"Cannot apply {file}: the earlier attempt of statement "
        f"{op.operation_index + 1} (query_id {op.query_id}) is still running on the "
        "server, and continuing would discard its query id. "
        f"{stop_running_advice(op.query_id)}",
    )


def _operation_is_completed(state: MigrationRowState | None, index: int) -> bool:
    if state is None:
        return False
    return any(
        op.operation_index == index and op.status == "completed"
        for op in state.operations
    )


def _sync_operation_state(
    index: int,
    identity: StatementIdentity,
    fingerprint: str,
    status: OperationStatus,
    last_error: str = "",
) -> OperationState:
    timestamp = iso_without_zone(datetime.now(tz=UTC))
    return OperationState.model_validate(
        {
            "operationIndex": index,
            "operationKey": identity.key,
            "operationType": identity.type,
            "queryId": "",
            "status": status,
            "startedAt": timestamp,
            "finishedAt": None if status == "started" else timestamp,
            "lastError": last_error,
            "fingerprint": fingerprint,
        }
    )
