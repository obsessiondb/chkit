"""Tests for `chkit.cli.safety_markers`."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from chkit.cli.commands.generate_cutover import apply_cutovers, resolve_cutover_flags
from chkit.cli.commands.migrate import _collect_destructive_markers_for_pending
from chkit.cli.migration_store import write_migration
from chkit.cli.safety_markers import (
    DestructiveOperationMarker,
    MigrationOperationSummary,
    NonSelectBarrier,
    collect_destructive_operations,
    extract_executable_statements,
    extract_migration_operation_summaries,
    extract_statement_operations,
    find_non_select_barriers,
    is_select_statement,
)
from chkit.core.model import SchemaDefinition, dictionary, materialized_view, table, view
from chkit.core.planner import plan_diff

# ---------- extract_migration_operation_summaries ----------


def test_extract_summaries_keeps_a_key_with_spaces_so_later_operations_stay_aligned() -> None:
    sql = """
      -- operation: create_table key=table:app.my events risk=safe
      CREATE TABLE app.`my events` (id UInt64) ENGINE = MergeTree() ORDER BY id;
      -- operation: create_view key=view:app.v1 risk=safe
      CREATE VIEW app.v1 AS SELECT id FROM app.`my events`;
    """
    # migrate pairs the n-th summary with the n-th statement; a summary lost to
    # the space would make it wait for v1 right after creating the table (#231).
    assert [
        f"{op.type} {op.key} {op.risk}" for op in extract_migration_operation_summaries(sql)
    ] == ["create_table table:app.my events safe", "create_view view:app.v1 safe"]


def test_extract_summaries_returns_empty_for_no_markers() -> None:
    sql = "CREATE TABLE t (id UInt64);"
    assert extract_migration_operation_summaries(sql) == []


def test_extract_summaries_parses_basic_marker() -> None:
    sql = "-- operation: create_table key=table:db.t risk=safe\nCREATE TABLE t (id UInt64);"
    [summary] = extract_migration_operation_summaries(sql)
    assert summary.type == "create_table"
    assert summary.key == "table:db.t"
    assert summary.risk == "safe"
    assert summary.mode == "sync"
    assert summary.before_retry is None


def test_extract_summaries_recognises_mode_async() -> None:
    sql = "-- operation: alter_table_modify_column key=table:db.t:c risk=caution mode=async\nALTER ...;"
    [summary] = extract_migration_operation_summaries(sql)
    assert summary.mode == "async"


def test_extract_summaries_picks_up_before_retry_line() -> None:
    sql = (
        "-- operation: alter_table_modify_column key=table:db.t:c risk=caution\n"
        "-- before-retry: TRUNCATE TABLE db.t;\n"
        "ALTER TABLE db.t ...;"
    )
    [summary] = extract_migration_operation_summaries(sql)
    assert summary.before_retry == "TRUNCATE TABLE db.t"


def test_extract_summaries_skips_before_retry_after_executable_sql() -> None:
    sql = (
        "-- operation: create_table key=table:db.t risk=safe\n"
        "CREATE TABLE t (id UInt64);\n"
        "-- before-retry: TRUNCATE TABLE db.t;"
    )
    [summary] = extract_migration_operation_summaries(sql)
    assert summary.before_retry is None


def test_extract_summaries_handles_multiple_operations() -> None:
    sql = (
        "-- operation: create_table key=table:db.a risk=safe\nCREATE TABLE a (id UInt64);\n"
        "\n"
        "-- operation: create_table key=table:db.b risk=safe\nCREATE TABLE b (id UInt64);"
    )
    summaries = extract_migration_operation_summaries(sql)
    assert [s.key for s in summaries] == ["table:db.a", "table:db.b"]


def test_extract_summaries_drops_malformed_lines() -> None:
    sql = "-- operation: garbage data\nCREATE TABLE t (id UInt64);"
    assert extract_migration_operation_summaries(sql) == []


# ---------- collect_destructive_operations (#888) ----------

_DESTRUCTIVE_OPERATIONS_FIXTURE = json.loads(
    (Path(__file__).resolve().parents[2] / "test/fixtures/destructive-operations.json").read_text(
        encoding="utf-8"
    )
)


@pytest.mark.parametrize(
    ("sql", "operations"),
    [
        pytest.param(case["sql"], case["operations"], id=case["name"])
        for case in _DESTRUCTIVE_OPERATIONS_FIXTURE["cases"]
    ],
)
def test_collect_destructive_operations(sql: str, operations: list[dict[str, str]]) -> None:
    found = collect_destructive_operations("m.sql", sql)
    assert [
        {"type": op.type, "key": op.key, "summary": op.summary, "warningCode": op.warning_code}
        for op in found
    ] == operations


# ---------- collect_destructive_operations ----------


def test_collect_destructive_markers_for_drop_table() -> None:
    sql = "-- operation: drop_table key=table:db.t risk=danger\nDROP TABLE db.t;"
    [marker] = collect_destructive_operations("m1.sql", sql)
    assert isinstance(marker, DestructiveOperationMarker)
    assert marker.type == "drop_table"
    assert marker.warning_code == "drop_table_data_loss"
    assert marker.migration == "m1.sql"


def test_collect_destructive_markers_detects_table_recreate() -> None:
    sql = (
        "-- operation: drop_table key=table:db.t risk=danger\nDROP TABLE db.t;\n"
        "-- operation: create_table key=table:db.t risk=safe\nCREATE TABLE t (id UInt64);"
    )
    [marker] = collect_destructive_operations("m1.sql", sql)
    assert marker.warning_code == "table_recreate_data_loss"
    assert "ALL ROWS are permanently deleted" in marker.impact


def test_collect_destructive_markers_for_drop_column() -> None:
    sql = "-- operation: alter_table_drop_column key=table:db.t:column:x risk=danger\nALTER TABLE db.t DROP COLUMN x;"
    [marker] = collect_destructive_operations("m.sql", sql)
    assert marker.warning_code == "drop_column_irreversible"


def test_collect_destructive_markers_for_drop_view() -> None:
    sql = "-- operation: drop_view key=view:db.v risk=danger\nDROP VIEW db.v;"
    [marker] = collect_destructive_operations("m.sql", sql)
    assert marker.warning_code == "drop_view_dependency_break"


def test_collect_destructive_markers_for_drop_materialized_view() -> None:
    sql = "-- operation: drop_materialized_view key=view:db.v risk=danger\nDROP MATERIALIZED VIEW db.v;"
    [marker] = collect_destructive_operations("m.sql", sql)
    assert marker.warning_code == "drop_view_dependency_break"


def test_collect_destructive_markers_default_warning_for_unknown_type() -> None:
    sql = "-- operation: weird_destructive key=table:db.t risk=danger\nDO_WEIRD_THING;"
    [marker] = collect_destructive_operations("m.sql", sql)
    assert marker.warning_code == "destructive_operation_review_required"


# ---------- collect_destructive_operations: unmarked SQL ----------


def test_scan_detects_unmarked_drop_table() -> None:
    sql = "DROP TABLE db.t;"
    [stmt] = collect_destructive_operations("m.sql", sql)
    assert stmt.type == "drop_table"


def test_scan_detects_unmarked_truncate() -> None:
    sql = "TRUNCATE TABLE db.t;"
    [stmt] = collect_destructive_operations("m.sql", sql)
    assert stmt.type == "truncate_table"


def test_scan_detects_unmarked_detach() -> None:
    sql = "DETACH TABLE db.t;"
    [stmt] = collect_destructive_operations("m.sql", sql)
    assert stmt.type == "detach"


def test_scan_detects_unmarked_drop_column() -> None:
    sql = "ALTER TABLE db.t DROP COLUMN x;"
    [stmt] = collect_destructive_operations("m.sql", sql)
    assert stmt.type == "alter_table_drop_column"


def test_scan_does_not_flag_truncate_function_call() -> None:
    # Statement does NOT include the noun keyword TABLE/DATABASE/ALL TABLES.
    sql = "SELECT truncate(x, 2) FROM t;"
    assert collect_destructive_operations("m.sql", sql) == []


def test_scan_skips_marker_covered_position() -> None:
    sql = (
        "-- operation: drop_table key=table:db.t risk=safe\n"
        "DROP TABLE db.t;"
    )
    # Marker present → trusted to planner classification, not flagged.
    assert collect_destructive_operations("m.sql", sql) == []


def test_scan_flags_extra_unmarked_statement() -> None:
    sql = (
        "-- operation: create_table key=table:db.a risk=safe\nCREATE TABLE a (id UInt64);\n"
        "DROP TABLE b;"  # extra, no marker
    )
    [stmt] = collect_destructive_operations("m.sql", sql)
    assert stmt.type == "drop_table"


def test_pending_scan_lists_unmarked_and_marked_statements_once_each_in_order(
    tmp_path: Path,
) -> None:
    (tmp_path / "005_mixed.sql").write_text(
        "DROP TABLE default.legacy;\n"
        "-- operation: drop_table key=table:default.old risk=danger\n"
        "DROP TABLE default.old;\n"
        "DROP TABLE default.extra;\n",
        encoding="utf-8",
    )
    markers = _collect_destructive_markers_for_pending(tmp_path, ["005_mixed.sql"])
    assert [(m.migration, m.type, m.key, m.summary) for m in markers] == [
        (
            "005_mixed.sql",
            "drop_table",
            "default.legacy",
            "unmarked destructive SQL: DROP TABLE default.legacy;",
        ),
        (
            "005_mixed.sql",
            "drop_table",
            "table:default.old",
            "drop_table key=table:default.old risk=danger",
        ),
        (
            "005_mixed.sql",
            "drop_table",
            "default.extra",
            "unmarked destructive SQL: DROP TABLE default.extra;",
        ),
    ]


def test_scan_ignores_commented_destructive() -> None:
    sql = "-- DROP TABLE t;\nCREATE TABLE u (id UInt64);"
    assert collect_destructive_operations("m.sql", sql) == []


# #642: every comment form ClickHouse reads, plus string literals and quoted
# names, is text the scan must not read as SQL.
@pytest.mark.parametrize(
    "sql",
    [
        "// DROP TABLE default.events\nSELECT 1;",
        "# DROP TABLE default.events\nSELECT 1;",
        "#! DROP TABLE default.events\nSELECT 1;",
        "/* DROP TABLE default.events */ SELECT 1;",
        "/* a /* b */ TRUNCATE TABLE default.events */ SELECT 1;",
        "SELECT 1 // DROP TABLE default.events\n;",
        "INSERT INTO default.log VALUES ('DROP TABLE default.events');",
        "SELECT $x$DETACH TABLE default.events$x$;",
        "SELECT 1 AS `DROP TABLE default.events`;",
        'SELECT 1 AS "ALTER TABLE t DROP COLUMN c";',
    ],
)
def test_scan_ignores_destructive_text_in_comments_strings_and_names(sql: str) -> None:
    assert collect_destructive_operations("m.sql", sql) == []


@pytest.mark.parametrize(
    ("sql", "type_", "key"),
    [
        ("DROP /* hand-written */ TABLE default.events;", "drop_table", "default.events"),
        ("DROP/**/TABLE default.events;", "drop_table", "default.events"),
        (
            "ALTER TABLE default.events DROP // why\nCOLUMN email;",
            "alter_table_drop_column",
            "default.events",
        ),
        ("TRUNCATE # all of it\nTABLE default.events;", "truncate_table", "default.events"),
        ("// cleanup\nDROP TABLE default.events;", "drop_table", "default.events"),
        ("/* TABLE default.wrong */ DROP TABLE default.events;", "drop_table", "default.events"),
        ("DROP TABLE default.events /* 'x */ -- y\n;", "drop_table", "default.events"),
        ("DETACH TABLE `events`;", "detach", "events"),
        # ClickHouse reads U+2018...U+2019 as a string, so the ASCII quotes inside
        # are text; the chkit lexer does not, and pairs them across the DROP.
        (
            "ALTER TABLE t COMMENT COLUMN x \u2018it's\u2019, DROP COLUMN y, COMMENT COLUMN z \u2018it's\u2019;",
            "alter_table_drop_column",
            "t",
        ),
        ("ALTER TABLE t COMMENT COLUMN x \u2018/*\u2019, DROP COLUMN y;", "alter_table_drop_column", "t"),
    ],
)
def test_scan_flags_destructive_statement_around_comments(sql: str, type_: str, key: str) -> None:
    markers = collect_destructive_operations("20260101_handwritten.sql", sql)
    assert [(m.type, m.key) for m in markers] == [(type_, key)]


def test_scan_flags_only_the_real_statement_after_a_commented_out_one() -> None:
    sql = (
        "SELECT 1 /* DROP TABLE default.a */; # DROP TABLE default.b\n"
        "TRUNCATE TABLE default.events;"
    )
    found = collect_destructive_operations("m.sql", sql)
    assert [f.type for f in found] == ["truncate_table"]
    assert found[0].summary == "unmarked destructive SQL: # DROP TABLE default.b\nTRUNCATE TABLE default.events;"


# ---------- collect_destructive_operations ----------


def test_unmarked_yields_synthesized_markers() -> None:
    sql = "DROP TABLE db.events;"
    [marker] = collect_destructive_operations("m.sql", sql)
    assert marker.risk == "danger"
    assert marker.type == "drop_table"
    assert marker.key == "db.events"
    assert "unmarked destructive SQL" in marker.summary


def test_unmarked_truncates_long_previews() -> None:
    long_stmt = "DROP TABLE " + ("x" * 200)
    sql = long_stmt + ";"
    [marker] = collect_destructive_operations("m.sql", sql)
    assert marker.summary.endswith("...")


def test_unmarked_key_extracts_db_table() -> None:
    sql = "TRUNCATE TABLE analytics.events;"
    [marker] = collect_destructive_operations("m.sql", sql)
    assert marker.key == "analytics.events"


def test_lists_exactly_the_danger_operations_of_a_generated_migration(tmp_path: Path) -> None:
    """#888, same case as the TS scanDestructive test.

    A marker counts only when it describes its SQL, so the keys and the SQL
    that generate writes must name the same objects.
    """

    def events(name: str, order_by: str, *extra: str) -> SchemaDefinition:
        return table(
            database="if",
            name=name,
            engine="MergeTree",
            primary_key=[order_by],
            order_by=[order_by],
            columns=[{"name": column, "type": "UInt64"} for column in ("id", "user_id", *extra)],
        )

    def mirror(as_: str) -> SchemaDefinition:
        return materialized_view(
            database="if", name="my mv.v1", to={"database": "if", "name": "kept"}, as_=as_
        )

    previous = [
        events("kept", "id", "old `col`", "old.col"),
        events("old-events.v1", "id"),
        events("recreated", "id"),
        events("cut over.v1", "id"),
        view(database="my.db", name="old view", as_="SELECT 1 AS id"),
        dictionary(
            database="if",
            name="old dict",
            attributes=[{"name": "id", "type": "UInt64"}],
            primary_key=["id"],
            source="CLICKHOUSE(TABLE 'kept')",
            layout="FLAT()",
            lifetime="0",
        ),
        mirror("SELECT 1 AS id, 2 AS user_id"),
    ]
    definitions = [
        events("kept", "id"),
        events("recreated", "user_id"),
        events("cut over.v1", "user_id"),
        mirror("SELECT 3 AS id, 4 AS user_id"),
    ]
    plan, _ = apply_cutovers(
        plan=plan_diff(previous, definitions),
        previous_definitions=previous,
        definitions=definitions,
        cutovers=resolve_cutover_flags(cutover=["if.cut over.v1=id"], copy=None, old_table="drop"),
        cluster=None,
        stamp="20261024120000",
    )
    danger = [(op.type, op.key) for op in plan.operations if op.risk == "danger"]
    assert {type_ for type_, _ in danger} == {
        "drop_table",
        "drop_view",
        "drop_dictionary",
        "alter_table_drop_column",
    }
    assert ("drop_materialized_view", "caution") in [(op.type, op.risk) for op in plan.operations]

    write_migration(
        tmp_path, tmp_path / "meta", definitions, plan, migration_id="1", cli_version="0.0.0"
    )
    markers = _collect_destructive_markers_for_pending(tmp_path, ["1_auto.sql"])
    assert [(m.type, m.key) for m in markers] == danger


# ---------- is_select_statement / find_non_select_barriers (#634) ----------


@pytest.mark.parametrize(
    "statement",
    [
        "SELECT query_id FROM system.processes WHERE query_kind IN ('Insert', 'AsyncInsertFlush');",
        "select 1",
        "  /* note */ -- line\n( (SELECT 1) ) UNION ALL (SELECT 2);",
        "// note\nWITH 1 AS x SELECT x;",
        "# note\nWITH x AS (SELECT 1), y AS (SELECT 2) SELECT * FROM x;",
        "WITH (SELECT 1) AS x SELECT x",
        "(WITH 1 AS x SELECT x);",
        "WITH 1 AS x SELECT `insert` FROM t",
        "SELECT * FROM (SELECT 1 AS insert, 2 AS parallel)",
        "SELECT query_id FROM system.processes AS insert WHERE query_kind = 'Insert'",
        "WITH 1 AS insert SELECT insert.x FROM t AS insert",
        "FROM system.processes SELECT query_id WHERE query_kind = 'Insert';",
    ],
)
def test_is_select_statement(statement: str) -> None:
    assert is_select_statement(statement)


@pytest.mark.parametrize(
    "statement",
    [
        "CREATE TABLE default.t (id UInt64) ENGINE = MergeTree ORDER BY id;",
        "EXCHANGE TABLES default.a AND default.b;",
        "INSERT INTO default.t SELECT 1;",
        "WITH 1 AS x INSERT INTO default.t SELECT x;",
        "with 1 as x insert into default.t values (1);",
        "(WITH 1 AS x INSERT INTO default.t SELECT x)",
        "SELECT 1 PARALLEL WITH CREATE TABLE default.t (id UInt64) ENGINE = MergeTree ORDER BY id;",
        "(SELECT 1) parallel /* c */ with DROP TABLE default.t",
        "WITH 1 AS x SELECT x PARALLEL WITH DROP TABLE default.t",
        "`SELECT` 1",
        "'SELECT'",
        "EXPLAIN SELECT 1",
        "FROM default.t SELECT 1 PARALLEL WITH DROP TABLE default.t",
        "SHOW PROCESSLIST",
        "/* SELECT */ DROP TABLE default.t",
        "",
    ],
)
def test_is_not_select_statement(statement: str) -> None:
    assert not is_select_statement(statement)


def test_find_non_select_barriers_lists_them_by_position() -> None:
    sql = "\n".join([
        "-- operation: create_table key=table:default.a risk=safe",
        "CREATE TABLE default.a (id UInt64) ENGINE = MergeTree ORDER BY id;",
        "-- operation: cutover_wait_for_inserts key=table:default.a:cutover:mirror_barrier "
        "risk=safe mode=barrier",
        "SELECT query_id FROM system.processes WHERE query_kind = 'Insert';",
        "-- operation: create_table key=table:default.b risk=safe mode=barrier",
        "CREATE TABLE default.b (id UInt64) ENGINE = MergeTree ORDER BY id;",
        "-- operation: exchange_tables key=table:default.a risk=caution mode=barrier",
        "EXCHANGE TABLES default.a AND default.b;",
        "",
    ])
    assert find_non_select_barriers(
        extract_executable_statements(sql), extract_migration_operation_summaries(sql)
    ) == [
        NonSelectBarrier(
            index=2,
            statement="CREATE TABLE default.b (id UInt64) ENGINE = MergeTree ORDER BY id;",
            summary="create_table key=table:default.b risk=safe mode=barrier",
        ),
        NonSelectBarrier(
            index=3,
            statement="EXCHANGE TABLES default.a AND default.b;",
            summary="exchange_tables key=table:default.a risk=caution mode=barrier",
        ),
    ]


def test_find_non_select_barriers_ignores_other_modes() -> None:
    sql = (
        "-- operation: create_table key=table:default.a risk=safe mode=async\n"
        "CREATE TABLE default.a (id UInt64) ENGINE = MergeTree ORDER BY id;\n"
        "DROP TABLE default.b;\n"
    )
    assert find_non_select_barriers(
        extract_executable_statements(sql), extract_migration_operation_summaries(sql)
    ) == []


# ---------- extract_statement_operations (#831) ----------
# test/fixtures/statement-operations.json is shared with TS
# (packages/cli/src/test/runtime/safety-markers.test.ts): both ports pair the
# same marker with each statement.

_STATEMENT_OPERATIONS: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parents[2] / "test/fixtures/statement-operations.json").read_text(
        encoding="utf-8"
    )
)


def _fields(op: MigrationOperationSummary | None) -> dict[str, Any] | None:
    if op is None:
        return None
    return {
        "type": op.type,
        "key": op.key,
        "risk": op.risk,
        "mode": op.mode,
        "beforeRetry": op.before_retry,
    }


@pytest.mark.parametrize(
    "case", [pytest.param(case, id=case["name"]) for case in _STATEMENT_OPERATIONS["cases"]]
)
def test_statement_operations_shared_cases(case: dict[str, Any]) -> None:
    sql = case["sql"]
    statements = extract_executable_statements(sql)
    assert [_fields(op) for op in extract_statement_operations(sql)] == case["operations"]
    assert len(case["operations"]) == len(statements)
    # What a release before #831 paired with each statement.
    ordered = extract_migration_operation_summaries(sql)
    legacy = [_fields(ordered[i]) if i < len(ordered) else None for i in range(len(statements))]
    assert legacy == (case["operations"] if case["legacy"] == "same" else case["legacy"])


def test_unmarked_drop_before_a_marked_statement_still_needs_allow_destructive() -> None:
    sql = "\n".join(
        [
            "DROP TABLE app.old;",
            "-- operation: create_table key=table:app.t risk=safe",
            "CREATE TABLE app.t (id UInt64) ENGINE = MergeTree ORDER BY id;",
        ]
    )
    assert [m.key for m in collect_destructive_operations("m.sql", sql)] == ["app.old"]


def test_danger_marker_after_a_byte_order_mark_still_needs_allow_destructive() -> None:
    sql = "\ufeff-- operation: drop_table key=table:app.t risk=danger\nDROP TABLE app.t;"
    assert [m.type for m in collect_destructive_operations("m.sql", sql)] == ["drop_table"]


def test_barrier_after_an_unmarked_statement_is_checked_at_its_own_statement() -> None:
    sql = "\n".join(
        [
            "INSERT INTO app.t VALUES (1);",
            "-- operation: insert_barrier key=table:app.t risk=safe mode=barrier",
            "SELECT 1 AS query_id;",
        ]
    )
    assert (
        find_non_select_barriers(
            extract_executable_statements(sql), extract_statement_operations(sql)
        )
        == []
    )
