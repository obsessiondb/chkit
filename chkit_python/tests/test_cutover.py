"""Zero-downtime cutover (``generate --cutover``, #202).

Ports of the TS ``packages/core/src/cutover.test.ts``,
``packages/cli/src/test/commands/generate/cutover.test.ts``, the cutover cases
of ``codegen/src/index.test.ts``, ``runtime/safety-markers.test.ts``,
``commands/migrate/apply-resume.test.ts``,
``packages/clickhouse/src/insert-barrier.test.ts`` and the cutover chunk SQL
case of ``plugin-backfill/src/chunking/sql.test.ts``.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

from chkit.cli.commands import migrate_apply
from chkit.cli.commands.generate_cutover import (
    apply_cutovers,
    carry_retained_definitions,
    resolve_cutover_flags,
    summarize_cutover,
)
from chkit.cli.commands.migrate_apply import ApplyMigrationInput, apply_migration
from chkit.cli.journal_store import MigrationRowState, OperationState
from chkit.cli.migration_store import (
    MigrationJournalEntry,
    _build_migration_content,
    checksum_sql,
)
from chkit.cli.safety_markers import extract_migration_operation_summaries
from chkit.clickhouse.ddl_propagation import parse_exchange_tables, wait_for_exchange
from chkit.clickhouse.insert_barrier import wait_for_insert_barrier
from chkit.clickhouse.replicas import ReplicaFanout
from chkit.core.cutover import (
    CutoverMetadata,
    CutoverOptions,
    CutoverRequest,
    PlannedCutover,
    cutover_names,
    format_cutover_metadata,
    parse_cutover_metadata,
    parse_cutover_request,
    plan_cutover,
    reads_table,
)
from chkit.core.model import (
    ChxValidationError,
    ColumnDefinition,
    MigrationPlan,
    SchemaDefinition,
    TableConstraintDefinition,
    TableDefinition,
    TableRenamedFrom,
    TableRetainedBy,
    materialized_view,
    table,
    view,
)
from chkit.core.on_cluster import apply_on_cluster_to_plan
from chkit.core.planner import plan_diff
from chkit.core.read_settings import STRICT_READ_SETTINGS
from chkit.core.sql_splitter import split_sql_statements
from chkit_plugin_backfill.chunking.sql import build_chunk_execution_sql
from chkit_plugin_backfill.chunking.types import Chunk, TableProfile

PLANS: list[dict[str, Any]] = json.loads(
    (Path(__file__).resolve().parents[2] / "test/fixtures/cutover-plans.json").read_text(
        encoding="utf-8"
    )
)


# The TS cutover.test.ts checks the same operations (a hash of each one's SQL), so the live
# scenarios in packages/cli/src/test/cutover*.e2e.test.ts cover this SQL too.
@pytest.mark.parametrize("case", PLANS, ids=[case["name"] for case in PLANS])
def test_plans_the_shared_cutover(case: dict[str, Any]) -> None:
    old: dict[str, Any] = {
        "database": "app", "name": "events", "engine": "MergeTree",
        "columns": case["columns"], "primaryKey": ["id"], "orderBy": ["id"],
    }
    new = table(**{**old, **case["change"]})
    operations = plan_cutover(
        old_def=table(**old), new_def=new, definitions=[new],
        request=CutoverRequest(database="app", table="events", key=["id"]),
        options=CutoverOptions(copy=case["copy"], old_table=case["oldTable"], stamp="20261024120000"),
    ).operations
    assert [
        f"{op.type} {op.key} "
        + hashlib.sha256(
            "\n".join([op.risk, op.mode or "", op.sql, op.before_retry or ""]).encode()
        ).hexdigest()
        for op in operations
    ] == case["operations"]


COLUMNS: list[Any] = [
    {"name": "id", "type": "UInt64"},
    {"name": "user_id", "type": "UInt64"},
    {"name": "payload", "type": "String"},
]


def events(
    order_by: list[str] | None = None,
    *,
    name: str = "events",
    engine: str = "MergeTree",
    columns: list[Any] | None = None,
    settings: dict[str, Any] | None = None,
) -> TableDefinition:
    order = order_by or ["id"]
    return table(
        database="app",
        name=name,
        engine=engine,
        columns=columns or COLUMNS,
        primaryKey=order,
        orderBy=order,
        settings=settings,
    )


def _norm(sql: str) -> str:
    """The normalization the cutover applies to a stored read-only setting."""
    return (
        f"multiIf(lower({sql}) = 'true', '1', lower({sql}) = 'false', '0', "
        f"ifNull(toString(toFloat64OrNull({sql})), {sql}))"
    )


_LIT_8192 = "'8192'"
_LIT_4096 = "'4096'"
_LIT_EMPTY = "''"
_GRANULARITY = (
    "if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192', "
    "extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)'))"
)


OLD = events(["id"])
NEW = events(["user_id", "id"])
STAMP = "20261024120000"


def plan(
    *,
    old_def: TableDefinition | None = None,
    new_def: TableDefinition | None = None,
    copy: str = "migration",
    old_table: str = "keep",
    cluster: str | None = None,
    key: list[str] | None = None,
    definitions: list[SchemaDefinition] | None = None,
    index_granularity: int | None = None,
) -> PlannedCutover:
    new = new_def or NEW
    return plan_cutover(
        old_def=old_def or OLD,
        new_def=new,
        request=CutoverRequest(database="app", table="events", key=key or ["id"]),
        options=CutoverOptions(
            copy=copy,  # type: ignore[arg-type]
            old_table=old_table,  # type: ignore[arg-type]
            cluster=cluster,
            stamp=STAMP,
            index_granularity=index_granularity,
        ),
        definitions=definitions if definitions is not None else [new],
    )


def messages(**kwargs: Any) -> list[str]:
    with pytest.raises(ChxValidationError) as info:
        plan(**kwargs)
    assert {issue.code for issue in info.value.issues} == {"cutover_unsupported"}
    return [issue.message for issue in info.value.issues]


# ---------- request / metadata ----------


def test_parse_cutover_request_reads_table_and_key() -> None:
    assert parse_cutover_request("app.events=id") == CutoverRequest("app", "events", ["id"])
    assert parse_cutover_request(" app.events = user_id, id ") == CutoverRequest(
        "app", "events", ["user_id", "id"]
    )


def test_parse_cutover_request_requires_a_key_and_a_qualified_table() -> None:
    with pytest.raises(ValueError, match=re.escape("--cutover app.events needs the columns")):
        parse_cutover_request("app.events")
    with pytest.raises(ValueError, match="needs the columns that identify a row"):
        parse_cutover_request("app.events=")
    with pytest.raises(ValueError, match=r"Expected <database>\.<table>=<key column>"):
        parse_cutover_request("events=id")


def test_cutover_metadata_round_trips_through_the_comment() -> None:
    metadata = CutoverMetadata(
        database="app",
        table="events",
        shadow="events__cutover_1",
        snapshot="events__cutover_1_snapshot",
        key=["id"],
        columns=["id", "payload"],
    )
    comment = format_cutover_metadata(metadata)
    assert comment.startswith('chkit cutover {"chkitCutover":1,"database":"app","table":"events"')
    assert parse_cutover_metadata(comment) == metadata
    assert parse_cutover_metadata("events table") is None
    assert parse_cutover_metadata('chkit cutover {"chkitCutover":2}') is None
    assert parse_cutover_metadata("chkit cutover not json") is None


# ---------- plan_cutover ----------


def test_names_temporary_objects_after_the_table_and_stamp() -> None:
    names = cutover_names("events", STAMP)
    assert (names.shadow, names.mirror, names.snapshot, names.reconcile, names.previous) == (
        "events__cutover_20261024120000",
        "events__cutover_20261024120000_mirror",
        "events__cutover_20261024120000_snapshot",
        "events__cutover_20261024120000_reconcile",
        "events_previous",
    )


def test_mirrors_snapshots_copies_verifies_and_swaps_in_order() -> None:
    ops = plan().operations
    assert [(op.type, op.key, op.risk, op.mode or "sync") for op in ops] == [
        ("cutover_validate", "table:app.events:cutover:start", "caution", "sync"),
        ("create_table", "table:app.events__cutover_20261024120000", "safe", "sync"),
        (
            "create_materialized_view",
            "materialized_view:app.events__cutover_20261024120000_mirror",
            "caution",
            "sync",
        ),
        ("cutover_wait_for_inserts", "table:app.events:cutover:mirror_barrier", "safe", "barrier"),
        ("create_table", "table:app.events__cutover_20261024120000_snapshot", "safe", "sync"),
        ("cutover_snapshot", "table:app.events:cutover:snapshot", "caution", "sync"),
        ("cutover_wait_for_inserts", "table:app.events:cutover:snapshot_barrier", "safe", "barrier"),
        ("cutover_copy", "table:app.events:cutover:copy", "caution", "async"),
        ("cutover_verify", "table:app.events:cutover:verify", "caution", "sync"),
        ("cutover_validate", "table:app.events:cutover:before_exchange", "caution", "sync"),
        ("exchange_tables", "table:app.events", "caution", "sync"),
        ("cutover_wait_for_inserts", "table:app.events:cutover:swap_barrier", "safe", "barrier"),
        (
            "drop_materialized_view",
            "materialized_view:app.events__cutover_20261024120000_mirror",
            "caution",
            "sync",
        ),
        ("cutover_validate", "table:app.events:cutover:after_exchange", "caution", "sync"),
        ("cutover_wait_for_inserts", "table:app.events:cutover:exchange_barrier", "safe", "barrier"),
        ("cutover_reconcile", "table:app.events:cutover:reconcile_unmirrored", "caution", "async"),
        ("create_table", "table:app.events__cutover_20261024120000_reconcile", "safe", "sync"),
        ("cutover_reconcile", "table:app.events:cutover:reconcile", "caution", "async"),
        ("cutover_attach", "table:app.events:cutover:attach_reconciled", "caution", "sync"),
        ("drop_table", "table:app.events__cutover_20261024120000_reconcile", "caution", "sync"),
        ("alter_table_rename_table", "table:app.events_previous:rename_table", "caution", "sync"),
        ("drop_table", "table:app.events__cutover_20261024120000_snapshot", "caution", "sync"),
    ]


def test_does_not_pin_flatten_nested_without_a_nested_column() -> None:
    assert all("flatten_nested" not in op.sql for op in plan().operations)


@pytest.mark.parametrize(
    ("copy", "cluster"), [("migration", None), ("backfill", None), ("migration", "c2")]
)
def test_verify_compares_rows_per_key(copy: str, cluster: str | None) -> None:
    engine = "ReplicatedMergeTree" if cluster else "MergeTree"
    cutover = plan(
        old_def=events(["id"], engine=engine),
        new_def=events(["user_id", "id"], engine=engine),
        copy=copy,
        cluster=cluster,
    )
    verify = next(op.sql for op in cutover.operations if op.type == "cutover_verify")
    row_hash = "cityHash64(tuple(`id`, `user_id`, `payload`))"
    assert f"toUInt8(1) AS src, {row_hash} AS h FROM app.{cutover.names.snapshot} UNION ALL" in verify
    assert f"toUInt8(0) AS src, {row_hash} AS h FROM app.{cutover.names.shadow})" in verify
    assert (
        "GROUP BY `id` HAVING snapshot_rows > 0 AND "
        "(snapshot_rows != shadow_rows OR snapshot_hash != shadow_hash)"
    ) in verify
    message = (
        "The table was not swapped."
        if copy == "migration"
        else "chkit plugin backfill plan --cutover app.events"
    )
    assert message in verify


def test_hashes_nullable_and_state_columns_as_rowbinary_ignoring_hash_table_order() -> None:
    # #868: the tuple hash fails for NULLs on ClickHouse 24.9-25.2 and for aggregate
    # states on 24.9-25.10.
    mixed: list[Any] = [
        {"name": "id", "type": "UInt64"},
        {"name": "price", "type": "Decimal64(2)", "nullable": True},
        {"name": "tags", "type": "Array(/* a comment */ `Nullable`(String))"},
        {"name": "label", "type": 'LowCardinality("Nullable"(String))'},
        {"name": "state", "type": "AggregateFunction(argMax, LowCardinality(String), DateTime)"},
        {"name": "j", "type": "JSON"},
        {"name": "named", "type": "Tuple(`Nullable` UInt8)"},
        {"name": "mixed", "type": "Tuple(a Nullable(UInt8), b JSON)"},
        {"name": "lower_json", "type": "Tuple(a Nullable(UInt8), b json)"},
        {"name": "escaped", "type": "Tuple(a Nullable(UInt8), b `\\x4aSON`(x Float64))"},
        {"name": "label_s", "type": "Nullable(Enum8('j\u017fon' = 1))"},
        {"name": "n", "type": "Nested(x Nullable(UInt8), y UInt8)"},
        {"name": "fields", "type": "Tuple(object_id UInt8, json Nullable(UInt8))"},
        {"name": "curly", "type": "Tuple(a Nullable(UInt8), b “JSON”)"},
        {"name": "total", "type": "AggregateFunction(sumIf, UInt64, UInt8)"},
        {"name": "users", "type": "AggregateFunction(uniq, UInt64)"},
        {"name": "counts", "type": "AggregateFunction(1, `sumMap`, Map(String, UInt64))"},
        {"name": "median", "type": "AggregateFunction(medianExactWeighted, UInt64, UInt64)"},
        {"name": "cramers", "type": "AggregateFunction(cramersV, UInt8, UInt8)"},
        {"name": "upper", "type": "AggregateFunction(SUM, UInt64)"},
        {"name": "nested_state", "type": "Tuple(String, AggregateFunction(uniq, UInt64))"},
        {"name": "up_to", "type": "AggregateFunction(uniqUpTo(2), UInt16)"},
        {"name": "json_modifier", "type": "JSON NOT NULL"},
    ]

    def unordered(column: str) -> str:
        row_bytes = f"formatRow('RowBinary', {column})"
        return (
            f"toTypeName({column}), arraySum(x -> cityHash64(x), splitByString('', {row_bytes}))"
        )

    old_def = events(columns=mixed)
    new_def = events(columns=mixed).model_copy(update={"order_by": ["id", "named"]})
    cutover = plan(old_def=old_def, new_def=new_def)
    verify = next(op.sql for op in cutover.operations if op.type == "cutover_verify")
    row_hash = (
        "cityHash64(tuple(`id`, toTypeName(`price`), formatRow('RowBinary', `price`), "
        "toTypeName(`tags`), formatRow('RowBinary', `tags`), "
        "toTypeName(`label`), formatRow('RowBinary', `label`), "
        "toTypeName(`state`), formatRow('RowBinary', `state`), `j`, `named`, `mixed`, "
        "`lower_json`, `escaped`, toTypeName(`label_s`), formatRow('RowBinary', `label_s`), "
        "toTypeName(`n.x`), formatRow('RowBinary', `n.x`), `n.y`, "
        "toTypeName(`fields`), formatRow('RowBinary', `fields`), `curly`, "
        "toTypeName(`total`), formatRow('RowBinary', `total`), "
        f"{unordered('`users`')}, {unordered('`counts`')}, "
        f"{unordered('`median`')}, {unordered('`cramers`')}, "
        "toTypeName(`upper`), formatRow('RowBinary', `upper`), "
        "toTypeName(`nested_state`), formatRow('RowBinary', `nested_state`), "
        "toTypeName(`up_to`), formatRow('RowBinary', `up_to`), `json_modifier`))"
    )
    assert f"toUInt8(1) AS src, {row_hash} AS h FROM app.{cutover.names.snapshot} UNION ALL" in verify
    assert f"toUInt8(0) AS src, {row_hash} AS h FROM app.{cutover.names.shadow})" in verify


def test_compares_a_numeric_read_only_setting_by_value() -> None:
    # ClickHouse may store 1e6 as 1000000. on one table and 1000000 on another (#511).
    ops = plan(new_def=events(settings={"index_granularity_bytes": 1e6})).operations
    guard = next(op for op in ops if op.type == "exchange_tables").before_retry or ""
    stored = "extract(engine_full, '(?:SETTINGS |, )index_granularity_bytes = ([^,]*)')"
    assert _norm(stored) in guard


def test_cuts_over_a_change_of_read_only_settings_only() -> None:
    # The layout tells the tables apart by those settings too (#511).
    new_def = events(settings={"index_granularity": 4096})
    ops = plan(new_def=new_def).operations
    guard = next(op for op in ops if op.type == "exchange_tables").before_retry or ""
    assert "if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '8192'," in guard
    created = next(op for op in ops if op.type == "create_table")
    assert "SETTINGS index_granularity = 4096;" in created.sql
    minmax = plan(new_def=events(settings={"add_minmax_index_for_numeric_columns": 1})).operations
    minmax_guard = next(op for op in minmax if op.type == "exchange_tables").before_retry or ""
    assert "add_minmax_index_for_numeric_columns = ([^,]*)" in minmax_guard


# An INSERT that resolved the table before the swap and the mirror's target
# after it wrote its rows to the old table only: they are attached to the new
# table, which does not run its materialized views again.
def test_reconciles_rows_the_swap_left_in_the_old_table() -> None:
    by_key = {op.key: op for op in plan().operations}
    ops = {op.type: op for op in plan().operations}

    def missing(copies: str) -> str:
        return (
            "WHERE (`id`) IN (SELECT `id` FROM (SELECT `id`, toUInt8(1) AS old FROM "
            "app.events__cutover_20261024120000 UNION ALL SELECT `id`, toUInt8(0) AS old FROM "
            f"app.events) GROUP BY `id` HAVING min(old) = 1 AND sum(old) {copies})"
        )

    # Rows the old table holds once never ran the views: INSERT them.
    unmirrored = by_key["table:app.events:cutover:reconcile_unmirrored"]
    assert unmirrored.sql == "\n".join(
        [
            "INSERT INTO app.events (`id`, `user_id`, `payload`)",
            "SELECT `id`, `user_id`, `payload` FROM app.events__cutover_20261024120000",
            missing("= 1"),
            "LIMIT 1 BY `id`",
            "SETTINGS insert_deduplicate = 0, select_sequential_consistency = 1;",
        ]
    )
    assert unmirrored.before_retry is None
    # Rows it holds twice did: attach them through the staging table.
    staged = by_key["table:app.events:cutover:reconcile"]
    assert staged.sql == "\n".join(
        [
            "INSERT INTO app.events__cutover_20261024120000_reconcile (`id`, `user_id`, `payload`)",
            "SELECT `id`, `user_id`, `payload` FROM app.events__cutover_20261024120000",
            missing("> 1"),
            "LIMIT 1 BY `id`",
            "SETTINGS insert_deduplicate = 0, select_sequential_consistency = 1;",
        ]
    )
    assert staged.before_retry == (
        "TRUNCATE TABLE IF EXISTS app.events__cutover_20261024120000_reconcile SYNC"
    )
    assert ops["cutover_attach"].sql == (
        "ALTER TABLE app.events ATTACH PARTITION ALL FROM app.events__cutover_20261024120000_reconcile;"
    )
    assert ops["cutover_attach"].before_retry is not None
    assert "the ATTACH may already have run" in ops["cutover_attach"].before_retry


def test_keep_mode_renames_the_old_table_and_retains_it() -> None:
    cutover = plan()
    assert cutover.operations[20].sql == (
        "RENAME TABLE IF EXISTS app.events__cutover_20261024120000 TO app.events_previous;"
    )
    assert cutover.retained is not None
    assert cutover.retained.name == "events_previous"
    assert cutover.retained.order_by == ["id"]
    assert cutover.retained.retained_by is not None
    assert cutover.retained.retained_by.cutover == "app.events"


def test_drop_mode_drops_the_old_table_as_a_guarded_destructive_step() -> None:
    cutover = plan(old_table="drop")
    drop = next(
        op
        for op in cutover.operations
        if op.type == "drop_table" and op.key == "table:app.events__cutover_20261024120000"
    )
    assert cutover.retained is None
    assert not any(op.type == "alter_table_rename_table" for op in cutover.operations)
    assert drop.risk == "danger"
    assert drop.sql == "DROP TABLE IF EXISTS app.events__cutover_20261024120000 SYNC;"
    assert drop.before_retry is not None
    assert "is not the pre-cutover table on every replica" in drop.before_retry


def test_backfill_mode_leaves_the_copy_to_the_plugin() -> None:
    ops = plan(copy="backfill").operations
    assert not any(op.type == "cutover_copy" for op in ops)
    verify = next(op for op in ops if op.type == "cutover_verify")
    assert "chkit plugin backfill plan --cutover app.events (then run the plan)" in verify.sql


def test_copies_columns_stored_in_old_and_insertable_in_new() -> None:
    old_def = events(
        ["id"],
        columns=[
            *COLUMNS,
            {"name": "dropped", "type": "String"},
            {"name": "day", "type": "Date", "defaultKind": "MATERIALIZED", "default": "fn:today()"},
        ],
    )
    new_def = events(
        ["user_id", "id"],
        columns=[
            *COLUMNS,
            {"name": "day", "type": "Date"},
            {"name": "added", "type": "String", "default": "x"},
        ],
    )
    assert plan(old_def=old_def, new_def=new_def).columns == ["id", "user_id", "payload", "day"]


def test_creates_the_snapshot_as_the_table_as_the_server_stores_it() -> None:
    # #524; TS cutover.test.ts asserts the same.
    snapshot = plan().operations[4].sql
    assert snapshot.startswith(
        "CREATE TABLE IF NOT EXISTS app.events__cutover_20261024120000_snapshot AS app.events\n"
        'COMMENT \'chkit cutover {"chkitCutover":1,"database":"app","table":"events"'
    )


def test_creates_a_replicated_snapshot_as_the_table_only_with_uuid_in_the_path() -> None:
    # ClickHouse expands {table} when it creates a table, so a copy could share its path.
    def snapshot_of(engine: str) -> str:
        cutover = plan(
            old_def=events(["id"], engine=engine),
            new_def=events(["user_id", "id"], engine=engine),
            cluster="c2",
        )
        ops = apply_on_cluster_to_plan(
            MigrationPlan.model_validate(
                {"operations": cutover.operations, "riskSummary": {}, "renameSuggestions": []}
            ),
            "c2",
        ).operations
        return next(
            op.sql for op in ops if op.key == "table:app.events__cutover_20261024120000_snapshot"
        )

    assert snapshot_of(
        "ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')"
    ).startswith(
        "CREATE TABLE IF NOT EXISTS app.events__cutover_20261024120000_snapshot "
        "ON CLUSTER 'c2' AS app.events\nCOMMENT "
    )
    for engine in (
        "ReplicatedMergeTree('/clickhouse/tables/{shard}/{database}/{table}', '{replica}')",
        "ReplicatedMergeTree",
    ):
        assert f"ENGINE = {engine}" in snapshot_of(engine)
        assert "ORDER BY (`id`)" in snapshot_of(engine)


def test_checks_the_table_stores_the_old_columns_no_more_and_no_fewer() -> None:
    # Before it creates anything; TS cutover.test.ts asserts the same.
    nested: list[Any] = [
        *COLUMNS,
        {"name": "meta", "type": "String"},
        {"name": "n", "type": "Nested\u0085(x UInt8)"},
    ]
    start = plan(
        old_def=events(["id"], columns=nested), new_def=events(["user_id", "id"], columns=nested)
    ).operations[0].sql
    stored = (
        "FROM system.columns WHERE database = 'app' AND table = 'events' "
        "AND default_kind NOT IN ('ALIAS', 'EPHEMERAL')"
    )
    assert (
        "(SELECT countIf(has(['n'], name) AND startsWith(type, 'Nested(')) "
        f"{stored}) AS unflattened_nested"
    ) in start
    assert (
        "throwIf(max(unflattened_nested) > 0, 'app.events stores a Nested column as one "
        "column (created with flatten_nested = 0)."
    ) in start
    assert start.index("throwIf(max(unflattened_nested)") < start.index(
        "throwIf(max(undeclared_columns)"
    )
    assert (
        "(SELECT countIf(NOT (has(['id', 'user_id', 'payload', 'meta', 'n.x'], name) "
        "OR (has(['n'], name) AND startsWith(type, 'Nested(')))) "
        f"{stored}) AS undeclared_columns"
    ) in start
    assert (
        "((SELECT count() FROM system.tables WHERE database = 'app' AND name = 'events') = 0 OR "
        "(SELECT hasAll(groupArray(name), ['id', 'user_id', 'payload', 'meta']) AND "
        "(hasAll(groupArray(name), ['n.x']) OR countIf(name = 'n' AND startsWith(type, 'Nested(')) > 0) "
        f"{stored})) AS declared_columns"
    ) in start
    assert (
        "throwIf(max(undeclared_columns) > 0, 'app.events stores a column that the schema "
        "does not declare"
    ) in start
    assert (
        "throwIf(min(declared_columns) = 0, 'app.events lacks a column that the schema declares"
    ) in start
    assert "declared_key" not in start


def test_recognizes_the_nested_parent_name_only_for_an_unflattened_nested_type() -> None:
    # TS cutover.test.ts asserts the same.
    nested = [*COLUMNS, {"name": "n", "type": "Nested(x UInt64)"}]
    start = plan(
        old_def=events(["id"], columns=nested),
        new_def=events(["user_id", "id"], columns=nested),
        old_table="drop",
    ).operations[0].sql
    declared = (
        "(has(['id', 'user_id', 'payload', 'n.x'], name) "
        "OR (has(['n'], name) AND startsWith(type, 'Nested(')))"
    )
    live = "FROM system.columns WHERE database = 'app' AND table = 'events'"
    assert (
        f"(SELECT countIf(NOT {declared}) {live} AND default_kind NOT IN ('ALIAS', 'EPHEMERAL')) "
        "AS undeclared_columns"
    ) in start
    assert (
        f"(SELECT countIf({declared} "
        "AND NOT has([('id', 1), ('user_id', 1), ('payload', 1), ('n.x', 1), ('n', 1)], "
        "(name, toUInt8(default_kind NOT IN ('ALIAS', 'EPHEMERAL'))))) "
        f"{live}) AS column_kinds"
    ) in start


def test_checks_the_table_stores_the_old_column_types() -> None:
    # The snapshot takes the types the server stores, and cityHash64 hides UInt32 vs
    # UInt64. ClickHouse stores Decimal64(2) as Decimal(18, 2), so the server renders
    # the schema's types too, from a one-row format() table: defaultValueOfTypeName
    # fails for some types before ClickHouse 26.4. TS cutover.test.ts asserts the same.
    typed: list[Any] = [
        *COLUMNS,
        {"name": "price", "type": "Decimal64(2)", "nullable": True},
        {"name": "n", "type": "Nested(x UInt8, `y z` Decimal64(2))"},
    ]
    start = plan(
        old_def=events(["id"], columns=typed), new_def=events(["user_id", "id"], columns=typed)
    ).operations[0].sql

    def server(type_: str) -> str:
        return (
            "replaceRegexpAll(replaceRegexpAll((SELECT toTypeName(c) FROM format(JSONEachRow, "
            f"'c {type_}', '{{}}')), "
            "',\\n *', ', '), '\\n *', '')"
        )

    assert (
        "(SELECT countIf(has(['id', 'user_id', 'payload', 'price', 'n.x', 'n.y z'], name) "
        f"AND NOT has([('id', {server('UInt64')}), ('user_id', {server('UInt64')}), "
        f"('payload', {server('String')}), ('price', {server('Nullable(Decimal64(2))')}), "
        f"('n.x', {server('Array(UInt8)')}), ('n.y z', {server('Array(Decimal64(2))')})], "
        "(name, type))) FROM system.columns WHERE database = 'app' AND table = 'events' "
        "AND default_kind NOT IN ('ALIAS', 'EPHEMERAL')) AS mistyped_columns"
    ) in start
    assert "concat('Nested('" not in start
    assert (
        "throwIf(max(mistyped_columns) > 0, 'app.events stores a column with another type "
        "than the schema declares"
    ) in start


@pytest.mark.parametrize("cluster", [None, "c2"])
def test_sets_cutover_type_check_settings_once_on_the_outer_query(cluster: str | None) -> None:
    # TS cutover.test.ts asserts the same.
    engine = "ReplicatedMergeTree" if cluster else "MergeTree"
    start = plan(
        old_def=events(["id"], engine=engine),
        new_def=events(["user_id", "id"], engine=engine),
        cluster=cluster,
    ).operations[0].sql
    assert start.endswith(";")
    settings = start[:-1].rsplit(") SETTINGS ", 1)[1].split(", ")
    assert "input_format_force_null_for_omitted_fields = 0" in settings
    assert "data_type_default_nullable = 0" in settings
    assert start.count("input_format_force_null_for_omitted_fields") == 1
    assert start.count("data_type_default_nullable") == 1


@pytest.mark.parametrize("cluster", [None, "c2"])
def test_moves_flattened_nested_leaves(cluster: str | None) -> None:
    nested = [*COLUMNS, {"name": "n", "type": "Nested(x UInt8, `y z` Decimal64(2))"}]
    engine = "ReplicatedMergeTree" if cluster else "MergeTree"
    settings = {"index_granularity": 4096}
    cutover = plan(
        old_def=events(["id"], columns=nested, engine=engine, settings=settings),
        new_def=events(["user_id", "id"], columns=nested, engine=engine, settings=settings),
        cluster=cluster,
    )
    sql = {op.key: op.sql for op in cutover.operations if not op.type.startswith("drop_")}
    verify = sql["table:app.events:cutover:verify"]
    snapshot = sql[f"table:app.{cutover.names.snapshot}"]
    for key in (
        f"materialized_view:app.{cutover.names.mirror}",
        "table:app.events:cutover:copy",
        "table:app.events:cutover:verify",
        "table:app.events:cutover:reconcile_unmirrored",
        "table:app.events:cutover:reconcile",
    ):
        assert "`n.x`, `n.y z`" in sql[key]
        assert "`n`" not in sql[key]
    assert "cityHash64(tuple(`id`, `user_id`, `payload`, `n.x`, `n.y z`))" in verify
    assert cutover.columns == ["id", "user_id", "payload", "n.x", "n.y z"]
    assert '"columns":["id","user_id","payload","n.x","n.y z"]' in snapshot
    for name in (cutover.names.shadow, cutover.names.reconcile):
        assert sql[f"table:app.{name}"].endswith(
            "SETTINGS index_granularity = 4096, flatten_nested = 1;"
        )
    assert cutover.retained is not None
    assert cutover.retained.settings == settings
    if cluster:
        start = sql["table:app.events:cutover:start"]
        assert "SETTINGS index_granularity = 4096, flatten_nested = 1\nCOMMENT " in snapshot
        assert "clusterAllReplicas('c2', view(" in start
        assert "AS unflattened_nested" in start


@pytest.mark.parametrize(
    ("body", "leaves", "rendered"),
    [
        ("“x” UInt8", ["n.x"], "`x` UInt8"),
        ("“a b” UInt8, c UInt8", ["n.a b", "n.c"], "`a b` UInt8, c UInt8"),
        ("“a,b” UInt8, “c(” UInt8", ["n.a,b", "n.c("], "`a,b` UInt8, `c(` UInt8"),
        ("“a'b” UInt8, “c`d” UInt8", ["n.a'b", "n.c`d"], r"`a'b` UInt8, `c\`d` UInt8"),
        (r"“a\x41” UInt8", [r"n.a\x41"], r"`a\\x41` UInt8"),
        ("“a--b” UInt8, “c/*d” UInt8", ["n.a--b", "n.c/*d"], "`a--b` UInt8, `c/*d` UInt8"),
        ("“a“b” UInt8, “😀” UInt8", ["n.a“b", "n.😀"], "`a“b` UInt8, `😀` UInt8"),
        ("“x”`UInt8`, `y`“UInt8”", ["n.x", "n.y"], "`x` `UInt8`, `y` `UInt8`"),
        (
            "/* “ */ “x” Enum8('“' = 1), “y” UInt8",
            ["n.x", "n.y"],
            "/* “ */ `x` Enum8('“' = 1), `y` UInt8",
        ),
        (
            "s Enum8(\u2018\u2019 = 0, \u2018in-progress\u2019 = 1)",
            ["n.s"],
            "s Enum8('' = 0, 'in-progress' = 1)",
        ),
        (
            "s Enum8(\u2018(\u2019 = 1), t Tuple(“), q(” UInt8)",
            ["n.s", "n.t"],
            "s Enum8('(' = 1), t Tuple(`), q(` UInt8)",
        ),
        ("s Enum8(\u2018a'\\x41\u2019 = 1)", ["n.s"], r"s Enum8('a\'\\x41' = 1)"),
    ],
)
def test_reads_the_curly_quotes_in_a_nested_type_as_clickhouse_does(
    body: str, leaves: list[str], rendered: str
) -> None:
    nested = [*COLUMNS, {"name": "n", "type": f"Nested({body})"}]
    cutover = plan(
        old_def=events(["id"], columns=nested),
        new_def=events(["user_id", "id"], columns=nested),
    )
    assert cutover.columns == ["id", "user_id", "payload", *leaves]
    key = f"table:app.{cutover.names.shadow}"
    shadow = next(op.sql for op in cutover.operations if op.key == key)
    assert f"`n` Nested({rendered})" in shadow


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("“a/*x” UInt64, “y*/b” UInt8", "“a/*x” UInt8, “y*/b” UInt8"),
        ("x Enum8(\u2018in progress\u2019 = 1)", "x Enum8(\u2018in  progress\u2019 = 1)"),
    ],
)
def test_refuses_a_nested_type_change_inside_curly_quotes(before: str, after: str) -> None:
    [problem] = messages(
        old_def=events(["id"], columns=[*COLUMNS, {"name": "n", "type": f"Nested({before})"}]),
        new_def=events(
            ["user_id", "id"], columns=[*COLUMNS, {"name": "n", "type": f"Nested({after})"}]
        ),
    )
    assert "column n changes type" in problem


def test_reads_a_line_break_after_a_curly_quoted_nested_field_name_as_no_type_change() -> None:
    cutover = plan(
        old_def=events(["id"], columns=[*COLUMNS, {"name": "n", "type": "Nested(“a--b” UInt8)"}]),
        new_def=events(
            ["user_id", "id"], columns=[*COLUMNS, {"name": "n", "type": "Nested(“a--b”\nUInt8)"}]
        ),
    )
    assert cutover.columns == ["id", "user_id", "payload", "n.a--b"]


def test_splits_a_cutover_migration_with_delimiters_in_curly_quoted_nested_field_names() -> None:
    nested = [*COLUMNS, {"name": "n", "type": "Nested(“a;b” UInt8, “c--d” UInt8)"}]
    operations = plan(
        old_def=events(["id"], columns=nested),
        new_def=events(["user_id", "id"], columns=nested),
    ).operations
    statements = split_sql_statements("\n".join(op.sql for op in operations))
    assert statements == [op.sql for op in operations]


@pytest.mark.parametrize(
    "type_",
    [
        "`Nested` /* comment */ (1 UInt8)",
        "Nested(x UInt64) -- comment",
        "Nested()",
        "Nested(\u2018x\u2019 UInt8)",
        "Nested(“x UInt8)",
    ],
)
def test_refuses_a_nested_column_whose_fields_cannot_be_read(type_: str) -> None:
    nested = [*COLUMNS, {"name": "n", "type": type_}]
    assert messages(
        old_def=events(["id"], columns=nested),
        new_def=events(["user_id", "id"], columns=nested),
    ) == [
        "Cannot cut over app.events: column n is Nested, but chkit cannot read its fields, "
        "so the mirror could not list its columns."
    ]


@pytest.mark.parametrize(
    "attributes",
    [
        {"defaultKind": "ALIAS", "default": {"expression": "arrayZip([toString(id)])"}},
        {"defaultKind": "MATERIALIZED", "default": {"expression": "arrayZip([toString(id)])"}},
        {"defaultKind": "EPHEMERAL"},
        {"defaultKind": "DEFAULT"},
        {"default": ""},
    ],
)
def test_refuses_a_nested_column_with_default_attributes(attributes: dict[str, object]) -> None:
    nested = [*COLUMNS, {"name": "n", "type": "Nested(x String)", **attributes}]
    old_def = events(["id"], columns=nested)
    new_def = events(["user_id", "id"], columns=nested)
    for old, new in ((old_def, NEW), (OLD, new_def), (old_def, new_def)):
        assert messages(old_def=old, new_def=new) == [
            "Cannot cut over app.events: column n is Nested with a DEFAULT, MATERIALIZED, "
            "ALIAS or EPHEMERAL expression; a cutover copies only plain Nested columns."
        ]


def test_checks_the_live_type_when_a_flattened_leaf_shares_a_declared_nested_name() -> None:
    nested = [
        *COLUMNS,
        {"name": "a", "type": "Nested(b UInt64)"},
        {"name": "a.b", "type": "Nested(c UInt64)"},
    ]
    start = plan(
        old_def=events(["id"], columns=nested), new_def=events(["user_id", "id"], columns=nested)
    ).operations[0].sql
    assert "countIf(has(['a', 'a.b'], name) AND startsWith(type, 'Nested('))" in start
    assert (
        "hasAll(groupArray(name), ['a.b.c']) OR countIf(name = 'a.b' AND startsWith(type, 'Nested(')) > 0"
    ) in start


@pytest.mark.parametrize("reverse", [False, True])
def test_refuses_stored_leaf_overlaps_with_different_declarations(reverse: bool) -> None:
    nested = [*COLUMNS, {"name": "n", "type": "Nested(x UInt64, y UInt64)"}]
    plain = [
        *COLUMNS,
        {"name": "n.x", "type": "Array(UInt64)"},
        {"name": "n.y", "type": "Array(UInt64)"},
    ]
    old, new = (plain, nested) if reverse else (nested, plain)
    assert messages(
        old_def=events(["id"], columns=old),
        new_def=events(["user_id", "id"], columns=new),
    ) == [
        f"Cannot cut over app.events: column {name} is stored in both the old and the new table, "
        "but declared differently, so the cutover would not copy it. Declare it the same way in both."
        for name in ("n.x", "n.y")
    ]


def test_pins_shadow_and_reconcile_when_only_new_definition_declares_nested() -> None:
    nested = [*COLUMNS, {"name": "n", "type": "Nested(x UInt64)"}]
    cutover = plan(new_def=events(["user_id", "id"], columns=nested))
    creates = {op.key: op.sql for op in cutover.operations if op.type == "create_table"}
    for name in (cutover.names.shadow, cutover.names.reconcile):
        assert "flatten_nested = 1;" in creates[f"table:app.{name}"]
    start = cutover.operations[0].sql
    assert (
        "(toUInt32OrZero(splitByChar('.', version())[1]) * 100 + "
        "toUInt32OrZero(splitByChar('.', version())[2]) >= 2501) AS flatten_nested_version"
    ) in start
    assert (
        "throwIf(min(flatten_nested_version) = 0, 'app.events: the cutover of a table with "
        "Nested columns creates its tables with flatten_nested = 1, which ClickHouse accepts "
        "in CREATE TABLE from version 25.1. Nothing was created or copied. Upgrade ClickHouse, "
        "or cut the table over by hand.')"
    ) in start
    assert "unflattened_nested" not in start


def test_checks_uncopied_old_nested_and_pins_only_a_snapshot_from_the_definition() -> None:
    nested = [*COLUMNS, {"name": "n", "type": "Nested(x UInt64)"}]
    local = plan(old_def=events(["id"], columns=nested))
    assert "AS unflattened_nested" in local.operations[0].sql
    assert "flatten_nested_version" not in local.operations[0].sql

    engine = "ReplicatedMergeTree"
    cutover = plan(
        old_def=events(["id"], columns=nested, engine=engine),
        new_def=events(["user_id", "id"], engine=engine),
        cluster="c2",
    )
    creates = {op.key: op.sql for op in cutover.operations if op.type == "create_table"}
    start = cutover.operations[0].sql
    assert "countIf(has(['n'], name) AND startsWith(type, 'Nested('))" in start
    assert "AS flatten_nested_version" in start
    assert "FROM clusterAllReplicas('c2', view(" in start
    assert "flatten_nested = 1\nCOMMENT " in creates[f"table:app.{cutover.names.snapshot}"]
    for name in (cutover.names.shadow, cutover.names.reconcile):
        assert "flatten_nested" not in creates[f"table:app.{name}"]


_EXPLICIT_FLATTEN_NESTED_GUARD = (
    "throwIf(min(flatten_nested_version) = 0, 'app.events: the schema sets flatten_nested, "
    "and the cutover creates its tables with that setting, which ClickHouse accepts "
    "in CREATE TABLE from version 25.1. Nothing was created or copied. Upgrade ClickHouse, "
    "or cut the table over by hand.')"
)


_FLATTEN_NESTED_KEYS = [
    "flatten_nested",
    "`flatten_nested`",
    '"flatten_nested"',
    "“flatten_nested”",
    r"`\x66latten_nested`",
    "flatten_nested /* c */",
    "\ufeffflatten_nested",
    "\u0085flatten_nested\u200b",
]


@pytest.mark.parametrize("value", [0, 1])
def test_checks_version_when_new_definition_sets_flatten_nested(value: int) -> None:
    start = plan(new_def=events(["user_id", "id"], settings={"flatten_nested": value})).operations[0].sql
    assert (
        "(toUInt32OrZero(splitByChar('.', version())[1]) * 100 + "
        "toUInt32OrZero(splitByChar('.', version())[2]) >= 2501) AS flatten_nested_version"
    ) in start
    assert _EXPLICIT_FLATTEN_NESTED_GUARD in start


@pytest.mark.parametrize("engine", ["MergeTree", "ReplicatedMergeTree"])
def test_checks_old_keys_before_comparing_layouts(engine: str) -> None:
    with pytest.raises(ChxValidationError) as error:
        plan(old_def=events(engine=engine, settings={"`flatten_nested`": 0}), new_def=events(engine=engine))
    assert error.value.issues[0].code == "invalid_setting_key"
    assert error.value.issues[0].message == (
        'In the previous snapshot, table:app.events has invalid settings key "`flatten_nested`". '
        "Write it as flatten_nested. Fix it in chkit/meta/snapshot.json and run generate again."
    )


def test_checks_explicit_old_flatten_nested_only_for_a_snapshot_from_the_schema() -> None:
    settings = {"flatten_nested": 0}
    local = plan(old_def=events(settings=settings))
    assert "flatten_nested_version" not in local.operations[0].sql

    engine = "ReplicatedMergeTree('/clickhouse/tables/{shard}/{database}/{table}', '{replica}')"
    cutover = plan(
        old_def=events(engine=engine, settings=settings),
        new_def=events(["user_id", "id"], engine=engine),
        cluster="c2",
    )
    start = cutover.operations[0].sql
    assert "AS flatten_nested_version" in start
    assert _EXPLICIT_FLATTEN_NESTED_GUARD in start
    snapshot = next(op for op in cutover.operations if op.key.endswith("_snapshot"))
    assert "flatten_nested = 0" in snapshot.sql


def test_uses_nested_message_when_snapshot_has_nested_and_new_definition_sets_setting() -> None:
    engine = "ReplicatedMergeTree"
    nested = [*COLUMNS, {"name": "n", "type": "Nested(x UInt64)"}]
    cutover = plan(
        old_def=events(engine=engine, columns=nested),
        new_def=events(["user_id", "id"], engine=engine, settings={"flatten_nested": 1}),
        cluster="c2",
    )
    start = cutover.operations[0].sql
    assert (
        "throwIf(min(flatten_nested_version) = 0, 'app.events: the cutover of a table with "
        "Nested columns"
    ) in start
    assert _EXPLICIT_FLATTEN_NESTED_GUARD not in start


@pytest.mark.parametrize("value", [0, 1])
@pytest.mark.parametrize("key", _FLATTEN_NESTED_KEYS)
def test_refuses_explicit_flatten_nested_on_either_definition(key: str, value: int) -> None:
    nested = [*COLUMNS, {"name": "n", "type": "Nested(x UInt64)"}]
    settings = {key: value}
    for old, new in (
        (events(["id"], columns=nested, settings=settings), NEW),
        (OLD, events(["user_id", "id"], columns=nested, settings=settings)),
    ):
        if old is not OLD and key != "flatten_nested":
            with pytest.raises(ChxValidationError) as error:
                plan(old_def=old, new_def=new)
            assert error.value.issues[0].code == "invalid_setting_key"
            continue
        assert messages(old_def=old, new_def=new) == [
            "Cannot cut over app.events: settings.flatten_nested is set on a table with Nested "
            "columns: the cutover creates its tables with flatten_nested = 1."
        ]


@pytest.mark.parametrize(
    "type_",
    ["Nested /* comment */ (x UInt64)", "`Nested`(x UInt64)", "“Nested”(x UInt64) /* comment */\u0085"],
)
def test_recognizes_nested_spellings_and_refuses_them_as_keys(type_: str) -> None:
    nested = [*COLUMNS, {"name": "n", "type": type_}]
    old = events(["id"], columns=nested)
    new = events(["user_id", "id"], columns=nested)
    cutover = plan(old_def=old, new_def=new)
    assert cutover.columns == ["id", "user_id", "payload", "n.x"]
    assert "AS flatten_nested_version" in cutover.operations[0].sql
    assert messages(old_def=old, new_def=new, key=["n"]) == [
        "Cannot cut over app.events: key column n is Nested; "
        "a key must be a column whose values identify a row."
    ]


def test_checks_every_replica_stores_uuid_in_the_path_when_the_snapshot_is_created_as_it() -> (
    None
):
    # AS copies the path the server stores, not the schema's. TS cutover.test.ts
    # asserts the same.
    engine = "ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')"
    start = plan(
        old_def=events(["id"], engine=engine),
        new_def=events(["user_id", "id"], engine=engine),
        cluster="c2",
    ).operations[0].sql
    # Only the engine's first argument is the path: {uuid} in a key or a setting
    # does not count.
    path_regex = r"'^Replicated\\w*MergeTree\\(\\s*\'((?:[^\'\\\\]|\\\\.)*)\''"
    assert (
        "((SELECT count() FROM system.tables WHERE database = 'app' AND name = 'events') = 0 OR "
        "(SELECT any(NOT startsWith(engine, 'Replicated') OR position(extract(engine_full, "
        f"{path_regex}), '{{uuid}}') > 0) "
        "FROM system.tables WHERE database = 'app' AND name = 'events')) AS uuid_path"
    ) in start
    assert (
        "throwIf(min(uuid_path) = 0, 'The replication path that app.events stores has no {uuid}"
    ) in start
    assert "FROM clusterAllReplicas('c2', view(" in start


def _settings(clause: str) -> dict[str, str]:
    # A repeated setting keeps its last value, as ClickHouse does.
    return {name: value for name, _, value in (setting.partition(" = ") for setting in clause.split(", "))}


def _outer_settings(sql: str, closing: str) -> dict[str, str]:
    # Statement 1's last SETTINGS clause, after ``closing``: other settings may share it (#869).
    _, found, clause = sql.rpartition(f"{closing} SETTINGS ")
    return _settings(clause.removesuffix(";")) if found and sql.endswith(";") else {}


def test_statement_1_uses_strict_read_settings_without_a_cluster() -> None:
    assert _settings(STRICT_READ_SETTINGS).items() <= _outer_settings(plan().operations[0].sql, ")").items()


def test_statement_1_uses_strict_read_settings_outside_cluster_all_replicas() -> None:
    engine = "ReplicatedMergeTree"
    start = plan(
        old_def=events(["id"], engine=engine),
        new_def=events(["user_id", "id"], engine=engine),
        cluster="c2",
    ).operations[0].sql
    assert _settings(STRICT_READ_SETTINGS).items() <= _outer_settings(start, "))").items()


def test_checks_the_table_stores_the_stored_columns_and_computes_the_alias_ones() -> None:
    # The mirror, the copy and the verify skip an ALIAS column, so a stored one would
    # lose its values. TS cutover.test.ts asserts the same.
    kinds: list[Any] = [
        *COLUMNS,
        {"name": "label", "type": "String", "default_kind": "ALIAS", "default": "fn:payload"},
    ]
    start = plan(
        old_def=events(["id"], columns=kinds), new_def=events(["user_id", "id"], columns=kinds)
    ).operations[0].sql
    assert (
        "(SELECT countIf(has(['id', 'user_id', 'payload', 'label'], name) AND NOT has("
        "[('id', 1), ('user_id', 1), ('payload', 1), ('label', 0)], "
        "(name, toUInt8(default_kind NOT IN ('ALIAS', 'EPHEMERAL'))))) "
        "FROM system.columns WHERE database = 'app' AND table = 'events') AS column_kinds"
    ) in start
    assert (
        "throwIf(max(column_kinds) > 0, 'app.events stores a column that the schema declares "
        "ALIAS or EPHEMERAL"
    ) in start


def test_checks_every_replica_has_no_ttl_when_the_snapshot_is_created_as_it() -> None:
    # AS keeps the table's TTLs. TS cutover.test.ts asserts the same.
    start = plan().operations[0].sql
    assert "(SELECT any(NOT match(replaceRegexpAll(create_table_query, " in start
    # Every identifier is quoted, so a column named TTL is not taken for one.
    assert (
        r", '\\bTTL\\b')) FROM system.tables WHERE database = 'app' AND name = 'events' "
        "SETTINGS show_create_query_identifier_quoting_rule = 'always')) AS no_ttl"
    ) in start
    assert "throwIf(min(no_ttl) = 0, 'app.events has a TTL" in start
    engine = "ReplicatedMergeTree"
    from_definition = plan(
        old_def=events(["id"], engine=engine),
        new_def=events(["user_id", "id"], engine=engine),
        cluster="c2",
    ).operations[0].sql
    assert "no_ttl" not in from_definition


def test_checks_every_replica_runs_clickhouse_24_9_or_later_for_both_snapshot_paths() -> None:
    engine = "ReplicatedMergeTree"
    as_table = plan().operations[0].sql
    from_definition = plan(
        old_def=events(["id"], engine=engine),
        new_def=events(["user_id", "id"], engine=engine),
        cluster="c2",
    ).operations[0].sql
    version = (
        "toUInt32OrZero(splitByChar('.', version())[1]) "
        "* 100 + toUInt32OrZero(splitByChar('.', version())[2]) >= 2409 AS supported_version"
    )
    guard = (
        "throwIf(min(supported_version) = 0, 'A cutover needs ClickHouse 24.9 or later on every "
        "replica: an older server cannot attach the table\\'s parts to the snapshot "
        "(ATTACH PARTITION ALL FROM). Nothing was created or copied.')"
    )

    assert f"FROM (SELECT {version}," in as_table
    assert f"FROM clusterAllReplicas('c2', view(SELECT {version}," in from_definition
    for start in (as_table, from_definition):
        assert start.startswith(f"SELECT\n  {guard},\n  throwIf(min(atomic) = 0,")


def test_checks_every_replica_stores_the_engine_of_the_old_definition() -> None:
    # AS copies the table's engine: a SummingMergeTree snapshot would merge rows away
    # before the copy. On ObsessionDB, engine is SharedMergeTree for every Shared
    # engine; engine_full names it. TS cutover.test.ts asserts the same.
    for engine, name, cluster in [
        ("MergeTree", "MergeTree", None),
        (
            "ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')",
            "ReplicatedMergeTree",
            "c2",
        ),
    ]:
        start = plan(
            old_def=events(["id"], engine=engine),
            new_def=events(["user_id", "id"], engine=engine),
            cluster=cluster,
        ).operations[0].sql
        assert (
            "((SELECT count() FROM system.tables WHERE database = 'app' AND name = 'events') = 0 "
            r"OR (SELECT any(extract(engine_full, '^\\w+') IN "
            f"('{name}', 'SharedMergeTree')) FROM system.tables WHERE database = 'app' AND "
            "name = 'events')) AS stored_engine"
        ) in start
        assert (
            "throwIf(min(stored_engine) = 0, 'app.events does not use the engine the schema "
            f"declares ({name})."
        ) in start


def test_checks_primary_key_before_26_7_when_the_snapshot_comes_from_the_definition() -> None:
    # TS cutover.test.ts asserts the same.
    engine = "ReplicatedMergeTree"
    start = plan(
        old_def=events(["id"], engine=engine),
        new_def=events(["user_id", "id"], engine=engine),
        cluster="c2",
    ).operations[0].sql
    assert (
        "((SELECT count() FROM system.tables WHERE database = 'app' AND name = 'events') = 0 OR "
        "(SELECT any(position(engine_full, ' PRIMARY KEY ') > 0) FROM system.tables WHERE "
        "database = 'app' AND name = 'events') OR toUInt32OrZero(splitByChar('.', version())[1]) "
        "* 100 + toUInt32OrZero(splitByChar('.', version())[2]) >= 2607) AS declared_key"
    ) in start
    assert (
        "throwIf(min(declared_key) = 0, 'app.events was created without PRIMARY KEY. Its replication "
        "path in the schema has no {uuid}, so the cutover\\'s snapshot is created from the schema "
        "with PRIMARY KEY, and before ClickHouse 26.7 the table\\'s parts do not attach to it. "
        "Nothing was created or copied. Recreate the table with PRIMARY KEY, or cut it over by hand: "
        'see "When a cutover does not fit" at '
        "https://chkit.obsessiondb.com/cli/generate/#when-a-cutover-does-not-fit.')"
    ) in start
    assert "uuid_path" not in start


def test_cluster_runs_data_steps_on_every_shard() -> None:
    engine = "ReplicatedMergeTree"
    cutover = plan(
        old_def=events(["id"], engine=engine),
        new_def=events(["user_id", "id"], engine=engine),
        cluster="c2",
    )
    ops = apply_on_cluster_to_plan(
        MigrationPlan.model_validate(
            {"operations": cutover.operations, "riskSummary": {}, "renameSuggestions": []}
        ),
        "c2",
    ).operations

    def sql_of(type_: str) -> list[str]:
        return [op.sql for op in ops if op.type == type_]

    assert sql_of("cutover_copy")[0] == "\n".join(
        [
            "INSERT INTO FUNCTION cluster('c2', 'app', 'events__cutover_20261024120000') "
            "(`id`, `user_id`, `payload`)",
            "SELECT `id`, `user_id`, `payload` FROM cluster('c2', 'app', "
            "'events__cutover_20261024120000_snapshot')",
            "WHERE (`id`) NOT IN (SELECT `id` FROM app.events__cutover_20261024120000)",
            "SETTINGS parallel_distributed_insert_select = 2, insert_deduplicate = 0;",
        ]
    )
    sync = [
        "SYSTEM SYNC REPLICA ON CLUSTER 'c2' app.events__cutover_20261024120000_snapshot LIGHTWEIGHT;",
        "SYSTEM SYNC REPLICA ON CLUSTER 'c2' app.events__cutover_20261024120000 LIGHTWEIGHT;",
    ]
    assert sql_of("cutover_sync_replicas") == [
        *sync,
        *sync,
        "SYSTEM SYNC REPLICA ON CLUSTER 'c2' app.events__cutover_20261024120000 LIGHTWEIGHT;",
        "SYSTEM SYNC REPLICA ON CLUSTER 'c2' app.events LIGHTWEIGHT;",
    ]
    assert "INSERT INTO FUNCTION cluster('c2', 'app', 'events') (" in sql_of("cutover_reconcile")[0]
    assert (
        "INSERT INTO FUNCTION cluster('c2', 'app', 'events__cutover_20261024120000_reconcile')"
        in sql_of("cutover_reconcile")[1]
    )
    assert sql_of("cutover_attach") == [
        "ALTER TABLE app.events ON CLUSTER 'c2' ATTACH PARTITION ALL FROM "
        "app.events__cutover_20261024120000_reconcile;"
    ]
    assert sql_of("cutover_verify")[0].startswith("SELECT throwIf(sum(bad) > 0, ")
    assert "FROM cluster('c2', view(SELECT count() AS bad" in sql_of("cutover_verify")[0]
    assert sql_of("exchange_tables") == [
        "EXCHANGE TABLES app.events AND app.events__cutover_20261024120000 ON CLUSTER 'c2';"
    ]
    assert "FROM clusterAllReplicas('c2', view(SELECT toUInt8(" in sql_of("cutover_validate")[1]
    snapshot = next(op for op in ops if op.type == "cutover_snapshot")
    assert snapshot.sql == (
        "ALTER TABLE app.events__cutover_20261024120000_snapshot ON CLUSTER 'c2' "
        "ATTACH PARTITION ALL FROM app.events;"
    )
    assert snapshot.before_retry == (
        "TRUNCATE TABLE IF EXISTS app.events__cutover_20261024120000_snapshot ON CLUSTER 'c2' SYNC"
    )


# ---------- refusals ----------


def test_refuses_engines_that_merge_rows_away() -> None:
    new_def = events(["user_id", "id"], engine="ReplacingMergeTree")
    assert messages(new_def=new_def) == [
        "Cannot cut over app.events: engine ReplacingMergeTree() is not supported: a cutover "
        "covers MergeTree, ReplicatedMergeTree and SharedMergeTree tables, whose rows are never "
        "merged away, so the copy can be verified row by row."
    ]


def test_refuses_missing_or_nullable_keys() -> None:
    assert "key column nope does not exist" in messages(key=["nope"])[0]
    nullable: list[Any] = [{"name": "id", "type": "UInt64", "nullable": True}, *COLUMNS[1:]]
    found = messages(
        old_def=events(["id"], columns=nullable),
        new_def=events(["user_id"], columns=nullable),
    )
    assert len(found) == 1
    assert "key column id is Nullable" in found[0]
    for type_ in [
        "Nullable(UInt64)",
        "LowCardinality(Nullable(String))",
        " LowCardinality ( Nullable (String))",
        # ClickHouse skips comments and reads quoted type names (#699).
        "LowCardinality(/* c */ Nullable(String))",
        "`LowCardinality`(Nullable(String))",
        "`Nullable`(UInt64)",
        '"Nullable" /* c */ (UInt64)',
        "-- c\nLowCardinality(`Nullable`(String))",
        # ClickHouse reads Unicode whitespace and “…” quotes too.
        "Nullable\u00a0(UInt64)",
        "LowCardinality(\u3000Nullable(String))",
        "\u201cNullable\u201d(UInt64)",
        "LowCardinality(\u201cNullable\u201d (String))",
        "Nullable\u0085\u180e(UInt64)",
        "\u200bNullable\u200c(UInt64)",
        "LowCardinality(\u200dNullable\u2060(String))",
    ]:
        inline: list[Any] = [{"name": "id", "type": type_}, *COLUMNS[1:]]
        found = messages(
            old_def=events(["id"], columns=inline),
            new_def=events(["user_id"], columns=inline),
        )
        assert len(found) == 1, type_
        assert "key column id is Nullable" in found[0], type_


def test_refuses_a_column_type_change() -> None:
    columns: list[Any] = [*COLUMNS[:2], {"name": "payload", "type": "LowCardinality(String)"}]
    found = messages(new_def=events(["user_id", "id"], columns=columns))
    assert len(found) == 1
    assert "column payload changes type" in found[0]


def test_refuses_an_engine_argument_only_change() -> None:
    found = messages(
        old_def=events(["id"], engine="ReplicatedMergeTree('/t/{uuid}', '{replica}')"),
        new_def=events(["id"], engine="ReplicatedMergeTree('/t2/{uuid}', '{replica}')"),
        cluster="c2",
    )
    assert len(found) == 1
    assert "only the engine arguments change" in found[0]


def test_refuses_keys_that_differ_only_in_spelling() -> None:
    # As the planner compares keys; TS cutover.test.ts asserts the same.
    old = events(["user_id", "id"], engine="ReplicatedMergeTree('/t/{uuid}', '{replica}')")
    new = table(
        database="app",
        name="events",
        engine="ReplicatedMergeTree('/t2/{uuid}', '{replica}')",
        columns=COLUMNS,
        primaryKey=["`user_id`,  id"],
        orderBy=['"user_id"', "id"],
    )
    found = messages(old_def=old, new_def=new, cluster="c2")
    assert len(found) == 1
    assert "only the engine arguments change" in found[0]


def test_refuses_a_key_and_partition_that_differ_only_in_literal_spelling() -> None:
    def spelled(path: str, tab: str) -> TableDefinition:
        key = f"splitByChar('{tab}', payload)[1]"
        return table(
            database="app",
            name="events",
            engine=f"ReplicatedMergeTree('{path}', '{{replica}}')",
            columns=COLUMNS,
            order_by=[key],
            partition_by=key,
        )

    old = spelled("/t/{uuid}", "\t")
    found = messages(old_def=old, new_def=spelled("/t2/{uuid}", r"\t"), cluster="c2")
    assert len(found) == 1
    assert "only the engine arguments change" in found[0]
    # A different value is a layout change, which the cutover supports.
    assert plan(old_def=old, new_def=spelled("/t2/{uuid}", r"\n"), cluster="c2")


def test_cuts_over_a_key_on_a_column_named_with_a_comma() -> None:
    # A key on column `a,b` to one on columns a and b, as the planner reads it;
    # TS cutover.test.ts asserts the same.
    named: list[Any] = [
        {"name": "a,b", "type": "UInt64"},
        {"name": "a", "type": "UInt64"},
        {"name": "b", "type": "UInt64"},
    ]
    ops = plan(
        old_def=events(["a,b"], columns=named),
        new_def=events(["a", "b"], columns=named),
        key=["a"],
    ).operations
    create = next(op for op in ops if op.type == "create_table")
    assert "PRIMARY KEY (`a`, `b`)" in create.sql
    assert any(op.type == "exchange_tables" for op in ops)


def test_refuses_a_replication_path_without_a_macro() -> None:
    engine = "ReplicatedMergeTree('/clickhouse/tables/{shard}/app/events', '{replica}')"
    found = messages(
        old_def=events(["id"], engine=engine),
        new_def=events(["user_id", "id"], engine=engine),
        cluster="c2",
    )
    assert len(found) == 2
    assert all("names no {table} or {uuid} macro" in message for message in found)


def test_refuses_plain_merge_tree_and_backfill_on_a_cluster() -> None:
    found = messages(cluster="c2", copy="backfill")
    assert len(found) == 3
    assert "engine MergeTree() with clickhouse.cluster" in found[0]
    assert "engine MergeTree() with clickhouse.cluster" in found[1]
    assert "--cutover-copy backfill is not supported with clickhouse.cluster" in found[2]


def test_refuses_a_replicated_table_without_a_cluster() -> None:
    engine = "ReplicatedMergeTree('/clickhouse/tables/{uuid}', '{replica}')"
    found = messages(
        old_def=events(["id"], engine=engine), new_def=events(["user_id", "id"], engine=engine)
    )
    assert len(found) == 2
    assert all(
        f"engine {engine} without clickhouse.cluster: the shadow table would exist on one "
        "replica only. Set clickhouse.cluster so every statement runs ON CLUSTER." in message
        for message in found
    )


def test_refuses_a_ttl_on_the_old_or_the_new_table() -> None:
    ttl = "toDateTime(id) + INTERVAL 1 DAY"
    expected = (
        f"Cannot cut over app.events: TTL {ttl} deletes rows in the background, at different "
        "times in the old and the new table, so the copy cannot be verified and the reconcile "
        "would insert expired rows again. Remove the TTL for the cutover and add it back in a "
        "separate migration."
    )
    assert messages(new_def=NEW.model_copy(update={"ttl": ttl})) == [expected]
    assert messages(old_def=OLD.model_copy(update={"ttl": ttl})) == [expected]


def test_refuses_a_rename_of_the_table_or_of_a_column() -> None:
    renamed_table = NEW.model_copy(update={"renamed_from": TableRenamedFrom(name="old_events")})
    assert messages(new_def=renamed_table) == [
        "Cannot cut over app.events: the table is also renamed. Rename it in a separate migration."
    ]
    body = ColumnDefinition.model_validate({"name": "body", "type": "String", "renamedFrom": "payload"})
    renamed_column = NEW.model_copy(update={"columns": [*NEW.columns[:2], body]})
    assert messages(new_def=renamed_column) == [
        "Cannot cut over app.events: column payload is renamed to body: the copy matches columns "
        "by name and would leave body empty. Rename the column in a separate migration."
    ]


def test_refuses_a_new_check_constraint() -> None:
    check = TableConstraintDefinition(name="positive", check="user_id > 0")
    assert messages(new_def=NEW.model_copy(update={"constraints": [check]})) == [
        "Cannot cut over app.events: CHECK constraint positive is new: rows the old table accepts "
        "would fail the mirror, and with it the writers' INSERTs. Add the constraint in a "
        "separate migration."
    ]
    # Unchanged CHECK constraints and ASSUME constraints are fine.
    assert plan(
        old_def=OLD.model_copy(update={"constraints": [check]}),
        new_def=NEW.model_copy(update={"constraints": [check]}),
    ).operations
    assume = TableConstraintDefinition(name="hint", assume="user_id > 0")
    assert plan(new_def=NEW.model_copy(update={"constraints": [assume]})).operations


def test_refuses_a_buffer_table_and_a_streaming_source_behind_an_intermediate_table() -> None:
    buffer = table(
        database="app",
        name="events_buffer",
        engine="Buffer('app', 'events', 16, 10, 100, 10000, 1000000, 10000000, 100000000)",
        columns=COLUMNS,
    )
    queue = table(
        database="app",
        name="events_queue",
        engine="Kafka('broker:9092', 'events', 'g', 'JSONEachRow')",
        columns=COLUMNS,
    )
    landing = table(database="app", name="events_landing", engine="Null", columns=COLUMNS)
    to_landing = materialized_view(
        database="app",
        name="queue_to_landing",
        to={"database": "app", "name": "events_landing"},
        as_="SELECT id, user_id, payload FROM app.events_queue",
    )
    to_events = materialized_view(
        database="app",
        name="landing_to_events",
        to={"database": "app", "name": "events"},
        as_="SELECT id, user_id, payload FROM app.events_landing",
    )
    found = messages(definitions=[NEW, buffer, queue, landing, to_landing, to_events])
    assert found == [
        "Cannot cut over app.events: Buffer table app.events_buffer flushes into app.events from "
        "a background thread, which the insert barrier cannot see. Drop it for the cutover and "
        "recreate it afterwards.",
        "Cannot cut over app.events: materialized view app.landing_to_events feeds app.events "
        "from the app.events_queue (Kafka) table, whose consumer is invisible to the insert "
        "barrier. Detach the consumer view for the cutover and attach it afterwards.",
    ]
    # A Buffer table into another table is fine.
    other = buffer.model_copy(
        update={"engine": "Buffer(app, other, 16, 10, 100, 10000, 1000000, 10000000, 100000000)"}
    )
    assert plan(definitions=[NEW, other]).operations
    # Quoted arguments match too.
    quoted = buffer.model_copy(
        update={"engine": 'Buffer(`app`, "events", 16, 10, 100, 10000, 1000000, 10000000, 100000000)'}
    )
    assert len(messages(definitions=[NEW, quoted])) == 1
    # Arguments trim JavaScript whitespace, as in TS (#580).
    bom = buffer.model_copy(
        update={
            "engine": "Buffer(\ufeffapp\ufeff, \ufeffevents, 16, 10, 100, 10000, 1000000, "
            "10000000, 100000000)"
        }
    )
    assert len(messages(definitions=[NEW, bom])) == 1
    nel = buffer.model_copy(
        update={
            "engine": "Buffer(app\x85, events, 16, 10, 100, 10000, 1000000, 10000000, 100000000)"
        }
    )
    assert plan(definitions=[NEW, nel]).operations


def test_validate_start_explains_leftovers_of_an_earlier_attempt() -> None:
    validate = plan().operations[0].sql
    assert (
        "If the tables were already swapped, events__cutover_20261024120000 is the pre-cutover "
        "table and may hold rows not yet reconciled into events: do not drop it. Inspect them "
        "before you run the migration again."
    ) in validate


def test_reads_table_matches_qualified_and_bare_reads() -> None:
    assert reads_table("SELECT * FROM app.events", ("app", "events"), "other")
    assert reads_table("SELECT * FROM app . `events`", ("app", "events"), "other")
    assert reads_table("select * from events", ("app", "events"), "app")
    assert not reads_table("select * from events", ("app", "events"), "other")
    assert not reads_table("SELECT * FROM app.events_queue", ("app", "events"), "app")


def test_refuses_invisible_writers_and_a_taken_previous_name() -> None:
    queue = table(
        database="app",
        name="events_queue",
        engine="Kafka('broker:9092', 'events', 'g', 'JSONEachRow')",
        columns=COLUMNS,
    )
    consumer = materialized_view(
        database="app",
        name="events_consumer",
        to={"database": "app", "name": "events"},
        as_="SELECT id, user_id, payload FROM app.events_queue",
    )
    refresher = materialized_view(
        database="app",
        name="events_refresh",
        to={"database": "app", "name": "events"},
        as_="SELECT 1 AS id",
        refresh={"every": "1 HOUR", "append": True},
    )
    previous = events(["id"], name="events_previous")
    found = messages(definitions=[NEW, queue, consumer, refresher, previous])
    assert len(found) == 3
    assert "materialized view app.events_consumer feeds app.events from the app.events_queue (Kafka) table" in found[0]
    assert "refreshable materialized view app.events_refresh writes into app.events" in found[1]
    assert "app.events_previous already exists in the schema" in found[2]
    # The drop mode does not keep the old table under that name.
    assert len(messages(definitions=[NEW, queue, consumer, previous], old_table="drop")) == 1


# ---------- migration file rendering + markers ----------


def test_renders_mode_and_before_retry_lines() -> None:
    sql = _build_migration_content(
        generated_at="2026-10-24T12:00:00Z",
        cli_version="0.0.0",
        definition_count=0,
        plan=MigrationPlan.model_validate(
            {
                "operations": [
                    {
                        "type": "cutover_wait_for_inserts",
                        "key": "table:app.t:cutover:mirror_barrier",
                        "risk": "safe",
                        "mode": "barrier",
                        "sql": "SELECT query_id FROM system.processes;",
                    },
                    {
                        "type": "exchange_tables",
                        "key": "table:app.t",
                        "risk": "caution",
                        "beforeRetry": "SELECT throwIf(1,\n 'swapped')",
                        "warning": "Check first.",
                        "sql": "EXCHANGE TABLES app.t AND app.s;",
                    },
                ],
                "riskSummary": {"safe": 1, "caution": 1, "danger": 0},
                "renameSuggestions": [],
            }
        ),
    )
    assert "\n".join(
        [
            "-- operation: cutover_wait_for_inserts key=table:app.t:cutover:mirror_barrier risk=safe mode=barrier",
            "SELECT query_id FROM system.processes;",
            "",
            "-- operation: exchange_tables key=table:app.t risk=caution",
            "-- before-retry: SELECT throwIf(1, 'swapped')",
            "-- Warning: Check first.",
            "EXCHANGE TABLES app.t AND app.s;",
        ]
    ) in sql
    summaries = extract_migration_operation_summaries(sql)
    assert [(s.type, s.mode, s.before_retry) for s in summaries] == [
        ("cutover_wait_for_inserts", "barrier", None),
        ("exchange_tables", "sync", "SELECT throwIf(1, 'swapped')"),
    ]


# ---------- insert barrier + exchange wait ----------


@dataclass
class _Rows:
    rows: list[dict[str, Any]]


@dataclass
class _ProcessesClient:
    """``polls`` lists the query ids system.processes returns on each read."""

    polls: list[list[str]]
    replicas: int = 1
    queries: list[str] = field(default_factory=list[str])
    sent_settings: list[dict[str, Any] | None] = field(
        default_factory=list[dict[str, Any] | None]
    )

    def query(self, sql: str, settings: dict[str, Any] | None = None) -> _Rows:
        self.queries.append(sql)
        self.sent_settings.append(settings)
        if "system.one" in sql:
            return _Rows([{"replicas": self.replicas}])
        reads = sum(1 for q in self.queries if "system.processes" in q)
        ids = self.polls[min(reads - 1, len(self.polls) - 1)]
        return _Rows([{"query_id": query_id} for query_id in ids])


_BARRIER = "SELECT query_id FROM system.processes WHERE query_kind IN ('Insert', 'AsyncInsertFlush');"


def test_barrier_returns_at_once_without_running_inserts() -> None:
    client = _ProcessesClient([[]])
    assert wait_for_insert_barrier(client, _BARRIER, sleep=lambda _s: None) == 0
    assert len([q for q in client.queries if "system.processes" in q]) == 1


def test_barrier_waits_only_for_inserts_of_the_first_read() -> None:
    client = _ProcessesClient([["a", "b"], ["b", "c"], ["c", "d"]])
    assert wait_for_insert_barrier(client, _BARRIER, sleep=lambda _s: None) == 2
    reads = [q for q in client.queries if "system.processes" in q]
    assert len(reads) == 3
    assert not reads[-1].endswith(";")


def test_barrier_reads_every_replica() -> None:
    client = _ProcessesClient([["a"], []], replicas=2)
    wait_for_insert_barrier(client, _BARRIER, sleep=lambda _s: None)
    assert "FROM clusterAllReplicas('default', system.processes) WHERE" in client.queries[-1]


def test_barrier_sends_settings_with_its_reads_only() -> None:
    client = _ProcessesClient([["a"], []], replicas=2)
    settings = {"max_execution_time": "60"}
    wait_for_insert_barrier(client, _BARRIER, settings=settings, sleep=lambda _s: None)
    # The replica probe is chkit's own query; the barrier's reads get the settings.
    assert client.sent_settings == [{"default_format": "JSONStrings"}, settings, settings]


def test_barrier_times_out_with_the_running_query_ids() -> None:
    clock = [0.0]

    def sleep(seconds: float) -> None:
        clock[0] += seconds

    client = _ProcessesClient([["a", "b"], ["a"]])
    with pytest.raises(
        RuntimeError,
        match=r"1 INSERT query that started before this step is still running after 3s \(query_id a\)",
    ):
        wait_for_insert_barrier(
            client,
            _BARRIER,
            sleep=sleep,
            now=lambda: clock[0],
            poll_interval_seconds=1.0,
            timeout_seconds=3.0,
        )


def test_barrier_rounds_elapsed_seconds_half_up_like_js() -> None:
    # TS prints Math.round(elapsed / 1000): a .5 tie rounds up, where Python's
    # round() rounds to even (2.5 -> 2, 30.5 -> 30).
    clock = [0.0]
    lines: list[str] = []

    def sleep(seconds: float) -> None:
        clock[0] += seconds

    client = _ProcessesClient([["a"], ["a"], ["a"]])
    with pytest.raises(RuntimeError, match=r"still running after 61s \(query_id a\)"):
        wait_for_insert_barrier(
            client,
            _BARRIER,
            sleep=sleep,
            now=lambda: clock[0],
            log=lines.append,
            poll_interval_seconds=30.5,
            timeout_seconds=61.0,
        )
    assert "  still waiting for 1 INSERT query (elapsed 31s)" in lines

    clock[0] = 0.0
    with pytest.raises(RuntimeError, match=r"still running after 3s \(query_id a\)"):
        wait_for_insert_barrier(
            _ProcessesClient([["a"], ["a"]]),
            _BARRIER,
            sleep=sleep,
            now=lambda: clock[0],
            poll_interval_seconds=2.5,
            timeout_seconds=2.5,
        )


def test_parse_exchange_tables() -> None:
    assert parse_exchange_tables(
        "EXCHANGE TABLES app.events AND app.`events shadow` ON CLUSTER 'c';"
    ) == (("app", "events"), ("app", "events shadow"))
    assert parse_exchange_tables("DROP TABLE app.events") is None


def test_wait_for_exchange_waits_for_uuid_agreement(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("chkit.clickhouse.ddl_propagation.time.sleep", lambda _: None)
    answers = [
        [
            {"database": "app", "name": "a", "replicas": 2, "uuids": 2, "sample_uuid": "u1"},
            {"database": "app", "name": "b", "replicas": 2, "uuids": 2, "sample_uuid": "u2"},
        ],
        [
            {"database": "app", "name": "a", "replicas": 2, "uuids": 1, "sample_uuid": "u2"},
            {"database": "app", "name": "b", "replicas": 2, "uuids": 1, "sample_uuid": "u1"},
        ],
    ]
    polls: list[str] = []

    class _Client:
        def query(self, sql: str, settings: object = None) -> _Rows:
            if "system.one" in sql:
                return _Rows([{"replicas": 2}])
            if sql.startswith("SELECT hostName() AS replica, engine"):
                return _Rows([])
            polls.append(sql)
            return _Rows(answers[min(len(polls) - 1, len(answers) - 1)])

    wait_for_exchange(_Client(), "EXCHANGE TABLES app.a AND app.b;")
    assert len(polls) == 2
    # The same SQL as TS waitForExchange: the names are string literals.
    assert polls[0] == (
        "SELECT database, name, count(DISTINCT hostName()) AS replicas, "
        "uniqExact(uuid) AS uuids, any(toString(uuid)) AS sample_uuid "
        "FROM clusterAllReplicas('default', system.tables) "
        "WHERE (database = 'app' AND name = 'a') OR (database = 'app' AND name = 'b') "
        "GROUP BY database, name"
    )


def test_wait_for_exchange_skips_on_cluster() -> None:
    class _Client:
        def query(self, _sql: str, settings: object = None) -> _Rows:
            msg = "no query expected"
            raise AssertionError(msg)

    wait_for_exchange(_Client(), "EXCHANGE TABLES app.a AND app.b ON CLUSTER 'c';", cluster="c")


# ---------- apply: sync before-retry + barrier ----------

_SQL = (
    "-- operation: cutover_validate key=table:default.t:cutover:start risk=caution\n"
    "SELECT 1;\n"
    "-- operation: exchange_tables key=table:default.t risk=caution\n"
    "-- before-retry: SELECT throwIf(swapped, 'already swapped')\n"
    "EXCHANGE TABLES default.t AND default.s;\n"
)


@dataclass
class _FakeStore:
    state: MigrationRowState | None = None
    appended: list[MigrationJournalEntry] = field(default_factory=list)

    def read_migration_state(self, _name: str) -> MigrationRowState | None:
        return self.state

    def write_migration_state(self, state: MigrationRowState) -> None:
        self.state = state

    def append_entry(self, entry: MigrationJournalEntry, *, chkit_version: str) -> None:
        _ = chkit_version
        self.appended.append(entry)


class _Runtime:
    def run_on_before_apply(self, context: Any) -> list[str]:
        return list(context.statements)

    def run_on_after_apply(self, _context: Any) -> None:
        return None


class _RecordingClient:
    def __init__(self, fail: str | None = None, polls: list[list[str]] | None = None) -> None:
        self.calls: list[str] = []
        self.reads: list[str] = []
        self._fail = fail
        self._polls = polls or [[]]

    def execute(self, statement: str, settings: dict[str, Any] | None = None) -> None:
        self.calls.append(statement)
        if self._fail is not None and statement.startswith(self._fail):
            msg = f"boom: {statement}"
            raise RuntimeError(msg)

    def query(self, sql: str, settings: dict[str, Any] | None = None) -> _Rows:
        if "system.one" in sql:
            msg = "no cluster"
            raise RuntimeError(msg)
        self.reads.append(sql)
        if "system.processes" in sql:
            index = sum(1 for read in self.reads if "system.processes" in read) - 1
            ids = self._polls[min(index, len(self._polls) - 1)]
            return _Rows([{"query_id": query_id} for query_id in ids])
        return _Rows([{"x": 1}])


def _op_state(index: int, status: str, type_: str, key: str) -> OperationState:
    return OperationState(
        operation_index=index,
        operation_key=key,
        operation_type=type_,
        query_id="",
        status=status,  # type: ignore[arg-type]
        started_at="2026-10-24 00:00:00.000",
        finished_at=None if status == "started" else "2026-10-24 00:00:01.000",
        last_error="",
        fingerprint="",
    )


def _state(operations: list[OperationState]) -> MigrationRowState:
    return MigrationRowState(
        name="m.sql",
        applied_at="2026-10-24 00:00:01.000",
        checksum=checksum_sql(_SQL),
        chkit_version="0.0.0-test",
        migration_completed=False,
        operations=operations,
    )


def _run(tmp_path: Path, sql: str, client: _RecordingClient, store: _FakeStore) -> None:
    (tmp_path / "m.sql").write_text(sql, encoding="utf-8")
    apply_migration(
        ApplyMigrationInput(
            client=cast(Any, client),
            journal_store=cast(Any, store),
            plugin_runtime=cast(Any, _Runtime()),
            config=cast(Any, SimpleNamespace(clickhouse=None)),
            table_scope=cast(Any, None),
            migrations_dir=tmp_path,
            file="m.sql",
            retry=None,
            log=lambda _line: None,
        )
    )


@pytest.fixture
def _apply_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(migrate_apply, "__version__", "0.0.0-test")
    monkeypatch.setattr("chkit.clickhouse.ddl_propagation.resolve_replica_fanout", lambda *_: None)
    monkeypatch.setattr("chkit.clickhouse.insert_barrier.resolve_replica_fanout", lambda *_: None)
    monkeypatch.setattr(
        "chkit.clickhouse.async_insert_guard.resolve_replica_fanout", lambda *_: None
    )


START = ("cutover_validate", "table:default.t:cutover:start")
EXCHANGE = ("exchange_tables", "table:default.t")


@pytest.mark.usefixtures("_apply_env")
def test_apply_does_not_run_before_retry_on_the_first_attempt(tmp_path: Path) -> None:
    client = _RecordingClient()
    _run(tmp_path, _SQL, client, _FakeStore())
    assert client.calls == ["SELECT 1;", "EXCHANGE TABLES default.t AND default.s;"]


@pytest.mark.usefixtures("_apply_env")
def test_apply_guard_stops_the_retry_of_an_interrupted_exchange(tmp_path: Path) -> None:
    client = _RecordingClient(fail="SELECT throwIf(swapped")
    store = _FakeStore(_state([_op_state(0, "completed", *START), _op_state(1, "started", *EXCHANGE)]))
    with pytest.raises(RuntimeError, match=r"boom: SELECT throwIf\(swapped"):
        _run(tmp_path, _SQL, client, store)
    assert client.calls == ["SELECT throwIf(swapped, 'already swapped')"]


@pytest.mark.usefixtures("_apply_env")
def test_apply_retries_a_failed_statement_once_its_guard_passes(tmp_path: Path) -> None:
    client = _RecordingClient()
    store = _FakeStore(_state([_op_state(0, "completed", *START), _op_state(1, "failed", *EXCHANGE)]))
    _run(tmp_path, _SQL, client, store)
    assert client.calls == [
        "SELECT throwIf(swapped, 'already swapped')",
        "EXCHANGE TABLES default.t AND default.s;",
    ]
    assert len(store.appended) == 1


@pytest.mark.usefixtures("_apply_env")
def test_apply_barrier_waits_instead_of_executing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sql = (
        "-- operation: cutover_wait_for_inserts key=table:default.t:cutover:mirror_barrier "
        "risk=safe mode=barrier\n" + _BARRIER + "\n"
    )
    client = _RecordingClient(polls=[["q1"], ["q1"], []])
    store = _FakeStore()

    def fast_barrier(*args: Any, **kwargs: Any) -> int:
        return wait_for_insert_barrier(*args, **kwargs, sleep=lambda _s: None)

    monkeypatch.setattr(migrate_apply, "wait_for_insert_barrier", fast_barrier)
    _run(tmp_path, sql, client, store)
    assert client.calls == []
    assert len([read for read in client.reads if "system.processes" in read]) == 3
    assert len(store.appended) == 1


# ---------- apply: fire-and-forget async insert guard ----------

_GUARD_SQL = (
    "-- operation: cutover_validate key=table:app.events:cutover:start risk=caution\n"
    "SELECT 1;\n"
    "-- operation: cutover_snapshot key=table:app.events:cutover:snapshot risk=caution\n"
    "ALTER TABLE app.events__cutover_1_snapshot ATTACH PARTITION ALL FROM app.events;\n"
    "-- operation: exchange_tables key=table:app.events risk=caution\n"
    "EXCHANGE TABLES app.events AND app.events__cutover_1;\n"
)


class _QueryLogClient(_RecordingClient):
    """query_log reports fire-and-forget async inserts into the tables ``busy`` returns."""

    def __init__(self, busy: Any) -> None:
        super().__init__()
        self.guard_reads: list[str] = []
        self._busy = busy

    def query(self, sql: str, settings: dict[str, Any] | None = None) -> _Rows:
        if "system.query_log" not in sql:
            return super().query(sql, settings)
        self.guard_reads.append(sql)
        return _Rows([{"table": name, "inserts": 3} for name in self._busy(sql)])


@pytest.mark.usefixtures("_apply_env")
def test_apply_checks_the_cutover_table_at_the_start_and_both_tables_before_the_exchange(
    tmp_path: Path,
) -> None:
    client = _QueryLogClient(lambda _sql: [])
    _run(tmp_path, _GUARD_SQL, client, _FakeStore())
    assert len(client.guard_reads) == 2
    assert "hasAny(tables, ['app.events'])" in client.guard_reads[0]
    assert "hasAny(tables, ['app.events', 'app.events__cutover_1'])" in client.guard_reads[1]
    assert len(client.calls) == 3


@pytest.mark.usefixtures("_apply_env")
def test_apply_stops_a_cutover_before_its_copy_while_fire_and_forget_inserts_run(
    tmp_path: Path,
) -> None:
    client = _QueryLogClient(lambda _sql: ["app.events"])
    with pytest.raises(
        migrate_apply.StatementError,
        match=r"(?s)Migration m.sql failed at statement 1 of 3:.*3 into app.events",
    ):
        _run(tmp_path, _GUARD_SQL, client, _FakeStore())
    assert client.calls == []


@pytest.mark.usefixtures("_apply_env")
def test_apply_refuses_the_exchange_when_such_inserts_started_during_the_cutover(
    tmp_path: Path,
) -> None:
    client = _QueryLogClient(
        lambda sql: ["app.events"] if "app.events__cutover_1" in sql else []
    )
    store = _FakeStore()
    with pytest.raises(migrate_apply.StatementError, match="wait_for_async_insert = 0"):
        _run(tmp_path, _GUARD_SQL, client, store)
    assert client.calls == [
        "SELECT 1;",
        "ALTER TABLE app.events__cutover_1_snapshot ATTACH PARTITION ALL FROM app.events;",
    ]
    # The refused EXCHANGE is not journaled as started.
    assert store.state is not None
    assert [op.operation_index for op in store.state.operations] == [0, 1]


@pytest.mark.usefixtures("_apply_env")
def test_apply_does_not_guard_other_statements(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The fake reports every table as present, so the DROP's wait would time out.
    monkeypatch.setattr(migrate_apply, "wait_for_ddl_propagation", lambda *_a, **_k: None)
    sql = (
        "-- operation: cutover_validate key=table:app.events:cutover:before_exchange risk=caution\n"
        "SELECT 1;\n"
        "-- operation: drop_table key=table:app.events__cutover_1 risk=danger\n"
        "DROP TABLE app.events__cutover_1;\n"
    )
    client = _QueryLogClient(lambda _sql: ["app.events"])
    _run(tmp_path, sql, client, _FakeStore())
    assert client.guard_reads == []


@pytest.mark.usefixtures("_apply_env")
def test_apply_stops_when_the_exchange_does_not_reach_every_replica(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Two replicas behind a load balancer, and system.tables never agrees on the swap.
    monkeypatch.setattr(
        "chkit.clickhouse.ddl_propagation.resolve_replica_fanout",
        lambda *_: ReplicaFanout(cluster="default", replicas=2),
    )
    monkeypatch.setattr("chkit.clickhouse.ddl_propagation.DEFINITION_WAIT_DEADLINE_SECONDS", 1)
    client = _QueryLogClient(lambda _sql: [])
    store = _FakeStore()
    with pytest.raises(
        RuntimeError,
        match=r"EXCHANGE TABLES app.events AND app.events__cutover_1 not applied on every "
        r"replica after \d+ checks: only 1 of the 2 tables are listed",
    ):
        _run(tmp_path, _GUARD_SQL, client, store)
    assert any("system.tables" in read for read in client.reads)
    assert store.appended == []
    # The EXCHANGE ran and is journaled as completed, so a re-run does not swap back.
    assert store.state is not None
    assert [op.status for op in store.state.operations] == ["completed"] * 3


@pytest.mark.usefixtures("_apply_env")
def test_apply_stops_when_another_propagation_wait_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # As in TS (#464): the migration fails and is not recorded as applied.
    def slow(*_args: Any, **_kwargs: Any) -> None:
        msg = "not visible yet"
        raise RuntimeError(msg)

    monkeypatch.setattr(migrate_apply, "wait_for_ddl_propagation", slow)
    sql = "-- operation: drop_table key=table:app.t risk=danger\nDROP TABLE app.t;\n"
    (tmp_path / "m.sql").write_text(sql, encoding="utf-8")
    store = _FakeStore()
    with pytest.raises(RuntimeError, match="not visible yet"):
        apply_migration(
            ApplyMigrationInput(
                client=cast(Any, _RecordingClient()),
                journal_store=cast(Any, store),
                plugin_runtime=cast(Any, _Runtime()),
                config=cast(Any, SimpleNamespace(clickhouse=None)),
                table_scope=cast(Any, None),
                migrations_dir=tmp_path,
                file="m.sql",
                retry=None,
                log=lambda _line: None,
            )
        )
    assert store.appended == []
    # The DROP ran and is journaled as completed, so a re-run does not replay it.
    assert store.state is not None
    assert [op.status for op in store.state.operations] == ["completed"]


# ---------- generate helpers ----------


def test_resolve_cutover_flags_defaults() -> None:
    resolved = resolve_cutover_flags(cutover=["app.events=id"], copy=None, old_table=None)
    assert resolved.requests == [CutoverRequest("app", "events", ["id"])]
    assert (resolved.copy, resolved.old_table) == ("migration", "keep")


def test_resolve_cutover_flags_rejects_invalid_usage() -> None:
    with pytest.raises(ValueError, match=re.escape('Invalid --cutover-copy "inline". Expected migration or backfill.')):
        resolve_cutover_flags(cutover=["app.events=id"], copy="inline", old_table=None)
    with pytest.raises(ValueError, match=re.escape('Invalid --cutover-old "archive". Expected keep or drop.')):
        resolve_cutover_flags(cutover=["app.events=id"], copy=None, old_table="archive")
    with pytest.raises(ValueError, match=re.escape("--cutover app.events is given more than once.")):
        resolve_cutover_flags(cutover=["app.events=id", "app.events=user_id"], copy=None, old_table=None)
    with pytest.raises(ValueError, match="add --cutover"):
        resolve_cutover_flags(cutover=[], copy=None, old_table="drop")


def _retained() -> TableDefinition:
    return events(["id"], name="events_previous").model_copy(
        update={"retained_by": TableRetainedBy(cutover="app.events")}
    )


def test_carry_retained_keeps_retained_tables_planned() -> None:
    retained, current = _retained(), NEW
    definitions = carry_retained_definitions(
        previous_definitions=[current, retained], definitions=[current], drop_retained=[]
    )
    assert definitions == [current, retained]
    assert plan_diff([current, retained], definitions).operations == []


def test_drop_retained_plans_the_drop() -> None:
    retained, current = _retained(), NEW
    definitions = carry_retained_definitions(
        previous_definitions=[current, retained],
        definitions=[current],
        drop_retained=["app.events_previous"],
    )
    assert definitions == [current]
    ops = plan_diff([current, retained], definitions).operations
    assert [(op.type, op.risk) for op in ops] == [("drop_table", "danger")]
    with pytest.raises(
        ValueError,
        match=r"--drop-retained app.events: no table retained by a cutover has that name "
        r"\(retained: app.events_previous\).",
    ):
        carry_retained_definitions(
            previous_definitions=[current, retained], definitions=[current], drop_retained=["app.events"]
        )


def test_apply_cutovers_replaces_the_recreate() -> None:
    plan_ = plan_diff([OLD], [NEW])
    assert [op.type for op in plan_.operations] == ["drop_table", "create_table"]
    result, cutovers = apply_cutovers(
        plan=plan_,
        previous_definitions=[OLD],
        definitions=[NEW],
        cutovers=resolve_cutover_flags(cutover=["app.events=id"], copy=None, old_table=None),
        cluster=None,
        stamp=STAMP,
    )
    assert not any(op.type == "drop_table" and op.key == "table:app.events" for op in result.operations)
    assert len([op for op in result.operations if op.type == "exchange_tables"]) == 1
    assert result.risk_summary.model_dump() == {"safe": 7, "caution": 15, "danger": 0}
    summary = summarize_cutover(cutovers[0])
    assert summary["table"] == "app.events"
    assert summary["retainedAs"] == "app.events_previous"
    assert summary["nextSteps"] == ["chkit migrate --apply"]


def test_apply_cutovers_refuses_a_table_that_is_not_recreated() -> None:
    with pytest.raises(ValueError, match=re.escape("--cutover app.events: the plan does not recreate app.events")):
        apply_cutovers(
            plan=plan_diff([OLD], [OLD]),
            previous_definitions=[OLD],
            definitions=[OLD],
            cutovers=resolve_cutover_flags(cutover=["app.events=id"], copy=None, old_table=None),
            cluster=None,
            stamp=STAMP,
        )


def test_apply_cutovers_refuses_a_dependent_view_recreated_in_the_same_migration() -> None:
    def counts(as_: str) -> SchemaDefinition:
        return materialized_view(
            database="app",
            name="events_counts_mv",
            to={"database": "app", "name": "events_counts"},
            as_=as_,
        )

    before = counts("SELECT user_id, count() AS n FROM app.events GROUP BY user_id")
    after = counts("SELECT user_id, count() AS n, max(id) AS last FROM app.events GROUP BY user_id")
    plan_ = plan_diff([OLD, before], [NEW, after])
    assert "drop_materialized_view" in [op.type for op in plan_.operations]
    with pytest.raises(
        ValueError,
        match=re.escape(
            "--cutover app.events: app.events_counts_mv reads from or writes into app.events and "
            "is recreated in the same migration, so it would miss every INSERT during the "
            "cutover. Change it in a separate migration, before or after the cutover."
        ),
    ):
        apply_cutovers(
            plan=plan_,
            previous_definitions=[OLD, before],
            definitions=[NEW, after],
            cutovers=resolve_cutover_flags(cutover=["app.events=id"], copy=None, old_table=None),
            cluster=None,
            stamp=STAMP,
        )


def test_apply_cutovers_refuses_a_recreated_view_that_reads_the_table() -> None:
    before = view(database="app", name="events_v", as_="SELECT id FROM events")
    after = view(database="app", name="events_v", as_="SELECT id, user_id FROM events")
    plan_ = plan_diff([OLD, before], [NEW, after])
    with pytest.raises(ValueError, match=re.escape("--cutover app.events: app.events_v reads from")):
        apply_cutovers(
            plan=plan_,
            previous_definitions=[OLD, before],
            definitions=[NEW, after],
            cutovers=resolve_cutover_flags(cutover=["app.events=id"], copy=None, old_table=None),
            cluster=None,
            stamp=STAMP,
        )


# ---------- backfill cutover chunk SQL ----------


def test_cutover_chunk_skips_keys_the_shadow_holds() -> None:
    chunk = Chunk.model_validate(
        {
            "id": "c1",
            "partitionId": "all",
            "ranges": [
                {"dimensionIndex": 0, "from": "100", "to": "200"},
                {"dimensionIndex": 1, "from": "5"},
            ],
            "estimate": {
                "rows": 1,
                "bytesCompressed": 1,
                "bytesUncompressed": 1,
                "confidence": "exact",
                "reason": "exact-count",
            },
            "analysis": {"lineage": []},
        }
    )
    profile = TableProfile.model_validate(
        {
            "database": "db",
            "table": "events__cutover_1_snapshot",
            "sortKeys": [
                {"name": "id", "type": "UInt64", "category": "numeric", "boundaryEncoding": "literal"},
                {"name": "toDate(ts)", "type": "Date", "category": "numeric", "boundaryEncoding": "literal"},
            ],
        }
    )
    sql = build_chunk_execution_sql(
        plan_id="p",
        chunk=chunk,
        target="db.events__cutover_1",
        source_target="db.events__cutover_1_snapshot",
        table=profile,
        target_columns=["id", "ts"],
        cutover_key=["id"],
    )
    assert sql.split("\n")[1:] == [
        "INSERT INTO db.events__cutover_1 (`id`, `ts`)",
        "SELECT `id`, `ts`",
        "FROM db.events__cutover_1_snapshot",
        "WHERE _partition_id = 'all'",
        "  AND id >= CAST('100', 'UInt64')",
        "  AND id < CAST('200', 'UInt64')",
        "  AND toDate(ts) >= CAST('5', 'Date')",
        "  AND (`id`) NOT IN (SELECT `id` FROM db.events__cutover_1 "
        "WHERE id >= CAST('100', 'UInt64') AND id < CAST('200', 'UInt64'))",
        "SETTINGS distributed_foreground_insert=1, materialized_views_ignore_errors=0, async_insert=0, asterisk_include_materialized_columns=0, "
        "asterisk_include_alias_columns=0, insert_deduplicate=0, select_sequential_consistency=1, "
        "allow_experimental_parallel_reading_from_replicas=0, parallel_distributed_insert_select=0, log_queries=1, "
        "log_queries_min_type='QUERY_START', log_queries_min_query_duration_ms=0, log_queries_probability=1",
    ]


def test_checks_the_old_table_stores_the_readonly_settings_before_it_creates_anything() -> None:
    start = plan().operations[0]
    assert start.type == "cutover_validate"
    assert (
        "((SELECT count() FROM system.tables WHERE database = 'app' AND name = 'events') = 0 OR "
        f"(SELECT any(tuple({_norm(_GRANULARITY)})) FROM system.tables WHERE database = "
        f"'app' AND name = 'events') = tuple({_norm(_LIT_8192)})) AS settings"
    ) in start.sql
    assert (
        "throwIf(min(settings) = 0, 'app.events does not store the read-only settings this "
        "migration expects (index_granularity = 8192)"
    ) in start.sql
    assert "Nothing was created or copied." in start.sql

    # A setting only the new table declares is expected absent from the old one.
    minmax = plan(
        new_def=events(settings={"add_minmax_index_for_numeric_columns": True})
    ).operations[0].sql
    assert f"= tuple({_norm(_LIT_EMPTY)}, {_norm(_LIT_8192)})) AS settings" in minmax
    assert "(add_minmax_index_for_numeric_columns unset, index_granularity = 8192)" in minmax


def test_takes_a_missing_index_granularity_as_the_configured_server_default() -> None:
    ops = plan(index_granularity=4096).operations
    assert f"= tuple({_norm(_LIT_4096)})) AS settings" in ops[0].sql
    assert (
        "if(extract(engine_full, '(?:SETTINGS |, )index_granularity = ([^,]*)') = '', '4096',"
    ) in ops[0].sql
    exchange = next(op for op in ops if op.type == "exchange_tables")
    assert "= '', '4096'," in (exchange.before_retry or "")
