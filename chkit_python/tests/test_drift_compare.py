"""Tests for `chkit.cli.commands.drift_diff` + `drift_compare`."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Literal

import pytest

from chkit.cli.commands.drift_compare import (
    KindMismatch,
    MapSqlCanonicalizer,
    ObjectDriftDetail,
    SchemaObjectShape,
    TableDriftDetail,
    collect_dictionary_sql_queries,
    collect_table_sql_fragments,
    collect_view_sql_queries,
    compare_dictionary_shape,
    compare_schema_objects,
    compare_table_shape,
    compare_view_shape,
    summarize_drift_reasons,
)
from chkit.cli.commands.drift_diff import (
    diff_by_name,
    diff_named_shape_maps,
    diff_settings,
)
from chkit.cli.commands.drift_payload import build_drift_payload
from chkit.clickhouse.client import QueryResult
from chkit.clickhouse.introspect import IntrospectedDictionary, IntrospectedTable, IntrospectedView
from chkit.core.codec import parse_codec
from chkit.core.model import (
    ColumnDefinition,
    ColumnInput,
    DictionaryDefinition,
    ProjectionDefinition,
    ProjectionInput,
    SettingValue,
    SkipIndexBloomFilter,
    SkipIndexInput,
    SkipIndexMinmax,
    SnapshotV1,
    TableDefinition,
    dictionary,
    materialized_view,
    table,
    view,
)

# ---------- diff_by_name ----------


def test_diff_by_name_missing_extra_changed() -> None:
    expected = [{"name": "a", "v": 1}, {"name": "b", "v": 2}, {"name": "c", "v": 3}]
    actual = [{"name": "a", "v": 1}, {"name": "b", "v": 99}, {"name": "d", "v": 4}]
    result = diff_by_name(expected, actual, lambda x: str(x["name"]), lambda x: str(x["v"]))
    assert result.missing == ["c"]
    assert result.extra == ["d"]
    assert result.changed == ["b"]


def test_diff_by_name_empty_lists() -> None:
    result = diff_by_name([], [], lambda _: "", lambda _: "")
    assert result.missing == result.extra == result.changed == []


# ---------- diff_settings ----------


def test_diff_settings_detects_value_mismatch_and_missing() -> None:
    diffs = diff_settings(
        {"index_granularity": 8192, "allow_nullable_key": True},
        {"index_granularity": "8192"},
    )
    assert "allow_nullable_key" in diffs
    assert "index_granularity" not in diffs


def test_diff_settings_orders_keys() -> None:
    diffs = diff_settings({"z": 1, "a": 1, "m": 1}, {})
    assert diffs == ["a", "m", "z"]


def test_diff_settings_orders_keys_by_code_point() -> None:
    # #703: same order as TS, U+FF5E before U+1F600 (a UTF-16 surrogate pair).
    high, fullwidth = "a\U0001f600", "a\uff5e"
    assert diff_settings({high: 1, fullwidth: 1}, {high: 2, fullwidth: 2}) == [fullwidth, high]


# ---------- diff_named_shape_maps ----------


def test_diff_named_shape_maps_diffs_changed_and_missing() -> None:
    diffs = diff_named_shape_maps({"a": "x", "b": "y"}, {"a": "x", "b": "z", "c": "w"})
    assert "b" in diffs
    assert "c" in diffs
    assert "a" not in diffs


# ---------- compare_schema_objects ----------


def _so(kind: str, database: str, name: str) -> SchemaObjectShape:
    return SchemaObjectShape(kind=kind, database=database, name=name)  # type: ignore[arg-type]


def test_compare_objects_detects_missing() -> None:
    expected = [_so("table", "db", "events")]
    actual: list[SchemaObjectShape] = []
    result = compare_schema_objects(expected, actual)
    assert result.missing == ["table:db.events"]
    assert any(d.code == "missing_object" for d in result.object_drift)


def test_compare_objects_detects_extra() -> None:
    expected: list[SchemaObjectShape] = []
    actual = [_so("table", "db", "events")]
    result = compare_schema_objects(expected, actual)
    assert result.extra == ["table:db.events"]
    assert any(d.code == "extra_object" for d in result.object_drift)


def test_compare_objects_detects_kind_mismatch_view_to_table() -> None:
    expected = [_so("view", "db", "events")]
    actual = [_so("table", "db", "events")]
    result = compare_schema_objects(expected, actual)
    assert result.missing == []
    assert result.extra == []
    assert result.kind_mismatches == [
        KindMismatch(object="db.events", expected="view", actual="table")
    ]


def test_compare_objects_identical_returns_empty_buckets() -> None:
    expected = [_so("table", "db", "events")]
    actual = [_so("table", "db", "events")]
    result = compare_schema_objects(expected, actual)
    assert result.missing == result.extra == []
    assert result.kind_mismatches == []
    assert result.object_drift == []


# ---------- summarize_drift_reasons ----------


def test_summarize_drift_aggregates_object_and_table_codes() -> None:
    expected = [_so("table", "db", "a")]
    object_result = compare_schema_objects(expected, [])
    table_drift: list[TableDriftDetail] = []
    summary = summarize_drift_reasons(object_result.object_drift, table_drift)
    assert summary.object == 1
    assert summary.table == 0
    assert summary.counts.get("missing_object") == 1


# ---------- compare_table_shape ----------


def _t(
    *,
    name: str = "t",
    columns: list[ColumnInput] | None = None,
    engine: str = "MergeTree",
    primary_key: list[str] | None = None,
    order_by: list[str] | None = None,
    settings: dict[str, SettingValue] | None = None,
    indexes: list[SkipIndexInput] | None = None,
    projections: list[ProjectionInput] | None = None,
    partition_by: str | None = None,
    ttl: str | None = None,
) -> TableDefinition:
    return table(
        database="db",
        name=name,
        engine=engine,
        columns=columns or [ColumnDefinition(name="id", type="UInt64")],
        primary_key=primary_key or ["id"],
        order_by=order_by or ["id"],
        settings=settings,
        indexes=indexes,
        projections=projections,
        partition_by=partition_by,
        ttl=ttl,
    )


def _it(
    *,
    name: str = "t",
    columns: list[ColumnDefinition] | None = None,
    engine: str | None = "MergeTree",
    primary_key: str | None = "(id)",
    order_by: str | None = "(id)",
    settings: dict[str, str] | None = None,
    indexes: list[object] | None = None,
    projections: list[ProjectionDefinition] | None = None,
    partition_by: str | None = None,
    ttl: str | None = None,
) -> IntrospectedTable:
    return IntrospectedTable(
        database="db",
        name=name,
        columns=columns or [ColumnDefinition(name="id", type="UInt64")],
        settings=settings or {},
        indexes=indexes or [],  # type: ignore[arg-type]
        projections=projections or [],
        engine=engine,
        primary_key=primary_key,
        order_by=order_by,
        partition_by=partition_by,
        ttl=ttl,
    )


def test_table_shape_no_drift_returns_none() -> None:
    assert compare_table_shape(_t(), _it()) is None


NESTED = ColumnDefinition(name="n", type="Nested(x UInt32, y Nullable(String))")
NESTED_X = ColumnDefinition(name="n.x", type="Array(UInt32)")
NESTED_Y = ColumnDefinition(name="n.y", type="Array(Nullable(String))")


def _compare_nested(
    expected: ColumnDefinition, actual: list[ColumnDefinition]
) -> TableDriftDetail | None:
    id_column = ColumnDefinition(name="id", type="UInt64")
    return compare_table_shape(
        _t(columns=[id_column, expected]), _it(columns=[id_column, *actual])
    )


def test_nested_flattened_leaves_keep_comment_codec_and_default() -> None:
    metadata = {"comment": "nested", "codec": parse_codec("ZSTD(3)"), "default_kind": "DEFAULT"}
    assert _compare_nested(
        NESTED.model_copy(update={**metadata, "default": "fn:[]"}),
        [column.model_copy(update={**metadata, "default": "[]"}) for column in (NESTED_X, NESTED_Y)],
    ) is None


def test_nested_whole_column_compares_as_declared() -> None:
    assert _compare_nested(NESTED, [NESTED]) is None
    changed = NESTED.model_copy(update={"type": "Nested(x UInt64, y Nullable(String))"})
    detail = _compare_nested(NESTED, [changed])
    assert detail is not None
    assert detail.changed_columns == ["n"]
    detail = _compare_nested(NESTED, [NESTED, NESTED_X])
    assert detail is not None
    assert detail.extra_columns == ["n.x"]


def test_nested_reports_leaf_changes_and_a_fully_missing_parent() -> None:
    detail = _compare_nested(NESTED, [
        NESTED_X.model_copy(update={"type": "Array(UInt64)"}),
        ColumnDefinition(name="n.w", type="Array(String)"),
    ])
    assert detail is not None
    assert detail.changed_columns == ["n.x"]
    assert detail.extra_columns == ["n.w"]
    assert detail.missing_columns == ["n.y"]
    detail = _compare_nested(NESTED, [])
    assert detail is not None
    assert detail.missing_columns == ["n"]


@pytest.mark.parametrize(("type_", "name", "live_type"), [
    ("Nested(z Nested(a UInt8, b String))", "n.z", "Array(Nested(a UInt8, b String))"),
    ("Nested(d Decimal(10,2))", "n.d", "Array(Decimal(10, 2))"),
    ("Nested(`z z` String)", "n.z z", "Array(String)"),
])
def test_nested_leaf_types(type_: str, name: str, live_type: str) -> None:
    assert _compare_nested(
        ColumnDefinition(name="n", type=type_), [ColumnDefinition(name=name, type=live_type)]
    ) is None


def test_nested_unreadable_type_stays_whole() -> None:
    detail = _compare_nested(ColumnDefinition(name="n", type="Nested()"), [NESTED_X])
    assert detail is not None
    assert detail.missing_columns == ["n"]
    assert detail.extra_columns == ["n.x"]
    assert detail.changed_columns == []


def test_nested_leaf_metadata_change_is_reported() -> None:
    detail = _compare_nested(
        NESTED.model_copy(update={"comment": "nested"}),
        [NESTED_X.model_copy(update={"comment": "other"}), NESTED_Y.model_copy(update={"comment": "nested"})],
    )
    assert detail is not None
    assert detail.changed_columns == ["n.x"]


# Declared columns whose leaves share a name, and what ClickHouse 26.3 stores for them.
_N = ("n", "Nested(x UInt8)")
_PLAIN = ("n.x", "String")
_TAG = ("n.tag", "String")
_OUTER = ("n", "Nested(p UInt8, r UInt8)")
_INNER = ("n.p", "Nested(q UInt16)")


@pytest.mark.parametrize(("declared", "live", "expected"), [
    # A column declared with a leaf's name replaces the leaf, in either order.
    ([_N, _PLAIN], [_PLAIN], None),
    ([_PLAIN, _N], [_PLAIN], None),
    # A dotted column that is no leaf of `n`.
    ([_N, _TAG], [_TAG], (["n"], [], [])),
    # A leaf with the name of another Nested column.
    (
        [_INNER, _OUTER],
        [("n.p.q", "Array(UInt16)"), ("n.p", "Array(UInt8)"), ("n.r", "Array(UInt8)")],
        None,
    ),
    # The first of two leaves with the same name.
    ([("n", "Nested(`p.q` UInt8)"), _INNER], [("n.p.q", "Array(UInt8)")], None),
])
def test_nested_follows_clickhouse_when_names_collide(
    declared: list[tuple[str, str]],
    live: list[tuple[str, str]],
    expected: tuple[list[str], list[str], list[str]] | None,
) -> None:
    def columns(items: list[tuple[str, str]]) -> list[ColumnDefinition]:
        return [ColumnDefinition(name=name, type=type_) for name, type_ in [("id", "UInt64"), *items]]

    detail = compare_table_shape(_t(columns=[*columns(declared)]), _it(columns=columns(live)))
    assert (
        detail and (detail.missing_columns, detail.extra_columns, detail.changed_columns)
    ) == expected


def test_table_shape_detects_extra_column() -> None:
    actual = _it(
        columns=[
            ColumnDefinition(name="id", type="UInt64"),
            ColumnDefinition(name="extra", type="String"),
        ]
    )
    detail = compare_table_shape(_t(), actual)
    assert detail is not None
    assert "extra_column" in detail.reason_codes
    assert "extra" in detail.extra_columns


def test_table_shape_detects_missing_column() -> None:
    expected = _t(columns=[
        ColumnDefinition(name="id", type="UInt64"),
        ColumnDefinition(name="ts", type="DateTime"),
    ])
    actual = _it()
    detail = compare_table_shape(expected, actual)
    assert detail is not None
    assert "missing_column" in detail.reason_codes


def test_table_shape_detects_engine_mismatch() -> None:
    detail = compare_table_shape(_t(engine="MergeTree"), _it(engine="ReplacingMergeTree"))
    assert detail is not None
    assert "engine_mismatch" in detail.reason_codes


# ObsessionDB and ClickHouse Cloud store Replicated* as Shared*, without the path and replica (#669).
@pytest.mark.parametrize(
    ("expected_engine", "actual_engine", "mismatch"),
    [
        ("ReplicatedMergeTree()", "SharedMergeTree", False),
        ("ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')", "SharedMergeTree", False),
        (
            "ReplicatedReplacingMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}', v)",
            "SharedReplacingMergeTree(v)",
            False,
        ),
        ("ReplicatedReplacingMergeTree(v)", "SharedReplacingMergeTree(v)", False),
        # ObsessionDB keeps an expression path as written.
        (
            "ReplicatedReplacingMergeTree(concat('/clickhouse/tables/', currentDatabase()), '{replica}', v)",
            "SharedReplacingMergeTree(concat('/clickhouse/tables/', currentDatabase()), '{replica}', v)",
            False,
        ),
        ("ReplicatedReplacingMergeTree($$/clickhouse/tables/{uuid}$$, $${replica}$$, v)", "SharedReplacingMergeTree(v)", False),
        ("ReplicatedVersionedCollapsingMergeTree(id, v)", "SharedVersionedCollapsingMergeTree(id, v)", False),
        ("ReplicatedReplacingMergeTree(v)", "SharedMergeTree", True),
        ("ReplicatedReplacingMergeTree('/p', '{replica}', v)", "SharedReplacingMergeTree(id)", True),
        # A server without Shared engines really has a non-replicated table.
        ("ReplicatedMergeTree()", "MergeTree", True),
    ],
)
def test_table_shape_replicated_engine_on_shared_server(
    expected_engine: str, actual_engine: str, mismatch: bool
) -> None:
    columns = [ColumnDefinition(name="id", type="UInt64"), ColumnDefinition(name="v", type="UInt64")]
    detail = compare_table_shape(
        _t(engine=expected_engine, columns=list(columns)), _it(engine=actual_engine, columns=columns)
    )
    assert (detail is not None and detail.engine_mismatch) is mismatch


# Column names and string literals in engine arguments are case-sensitive (#673).
# The server rewrites the case of function names and operator keywords only.
@pytest.mark.parametrize(
    ("expected_engine", "actual_engine", "mismatch"),
    [
        ("CollapsingMergeTree(Sign)", "CollapsingMergeTree(sign)", True),
        ("ReplacingMergeTree(Ver)", "ReplacingMergeTree(ver)", True),
        ("VersionedCollapsingMergeTree(Sign, Version)", "VersionedCollapsingMergeTree(sign, Version)", True),
        ("SummingMergeTree((Value, Version))", "SummingMergeTree((value, Version))", True),
        ("GraphiteMergeTree('graphite_rollup')", "GraphiteMergeTree('Graphite_Rollup')", True),
        ("ReplicatedReplacingMergeTree('/p', '{replica}', Ver)", "SharedReplacingMergeTree(ver)", True),
        ("Distributed(c, app, t, Sign)", "Distributed('c', 'app', 't', sign)", True),
        ("ReplacingMergeTree(And)", "ReplacingMergeTree(and)", True),
        ("SummingMergeTree((From, Value))", "SummingMergeTree((from, Value))", True),
        ("CollapsingMergeTree(Sign)", "CollapsingMergeTree(Sign)", False),
        ("ReplacingMergeTree( Ver )", "ReplacingMergeTree(Ver)", False),
        ("ReplicatedReplacingMergeTree('/p', '{replica}', Ver)", "SharedReplacingMergeTree(Ver)", False),
        ("Distributed(c, app, t, RAND())", "Distributed('c', 'app', 't', rand())", False),
        ("Distributed(c, app, t, If(Sign > 1, 1, 0))", "Distributed('c', 'app', 't', if(Sign > 1, 1, 0))", False),
        (
            "Distributed(c, app, t, Path is not null and TRUE)",
            "Distributed('c', 'app', 't', Path IS NOT NULL AND true)",
            False,
        ),
        ("Distributed(c, app, t, id is distinct from 0)", "Distributed('c', 'app', 't', id IS DISTINCT FROM 0)", False),
        ("Distributed(c, app, t, s not like 'a')", "Distributed('c', 'app', 't', s NOT LIKE 'a')", False),
    ],
)
def test_table_shape_engine_argument_case(expected_engine: str, actual_engine: str, mismatch: bool) -> None:
    detail = compare_table_shape(_t(engine=expected_engine), _it(engine=actual_engine))
    assert (detail is not None and detail.engine_mismatch) is mismatch


# A quoted name compares as the server writes it back (#679).
@pytest.mark.parametrize(
    ("expected_engine", "actual_engine", "mismatch"),
    [
        # The server writes the Null engine as `Null`.
        ("Null", "`Null`", False),
        ("Null()", "`Null`", False),
        ("`Null`", "`Null`", False),
        # It writes a quoted name bare unless the name needs its quotes.
        ("ReplacingMergeTree(`Ver`)", "ReplacingMergeTree(Ver)", False),
        ('ReplacingMergeTree("Ver")', "ReplacingMergeTree(Ver)", False),
        ("`ReplacingMergeTree`(Ver)", "ReplacingMergeTree(Ver)", False),
        ("ReplacingMergeTree(`from`)", "ReplacingMergeTree(from)", False),
        ("ReplacingMergeTree(`And`)", "ReplacingMergeTree(And)", False),
        ("SummingMergeTree((`Value`, `my v`))", "SummingMergeTree((Value, `my v`))", False),
        ("Distributed(c, app, t, sipHash64(`my id`, `id`))", "Distributed('c', 'app', 't', sipHash64(`my id`, id))", False),
        ("ReplacingMergeTree(`my ver`)", "ReplacingMergeTree(`my ver`)", False),
        ('ReplacingMergeTree("my ver")', "ReplacingMergeTree(`my ver`)", False),
        ("ReplacingMergeTree(`a.b`)", "ReplacingMergeTree(`a.b`)", False),
        ("ReplacingMergeTree(`1v`)", "ReplacingMergeTree(`1v`)", False),
        ("ReplacingMergeTree(`a``b`)", "ReplacingMergeTree(`a\\`b`)", False),
        ("ReplacingMergeTree(`null`)", "ReplacingMergeTree(`null`)", False),
        ("ReplacingMergeTree(`select`)", "ReplacingMergeTree(`select`)", False),
        # Newer servers quote `cube` as a keyword, older ones write it bare.
        ("ReplacingMergeTree(`cube`)", "ReplacingMergeTree(cube)", False),
        ("ReplacingMergeTree(`cube`)", "ReplacingMergeTree(`cube`)", False),
        # Quoting that changes the name or what it means still counts: a bare `true` or `nan` is a literal.
        ("ReplacingMergeTree(`Ver`)", "ReplacingMergeTree(ver)", True),
        ("ReplacingMergeTree(`from`)", "ReplacingMergeTree(From)", True),
        ("ReplacingMergeTree(`my ver`)", "ReplacingMergeTree(`my Ver`)", True),
        ("ReplacingMergeTree(`a.b`)", "ReplacingMergeTree(a.b)", True),
        ("ReplacingMergeTree(`ab`)", "ReplacingMergeTree(`a\\`b`)", True),
        ("ReplacingMergeTree(`Null`)", "ReplacingMergeTree(`null`)", True),
        ("ReplacingMergeTree(`true`)", "ReplacingMergeTree(true)", True),
        ("ReplacingMergeTree(`nan`)", "ReplacingMergeTree(nan)", True),
        # In an expression, as the server writes a sharding key back.
        ("Distributed(c, app, t, cityHash64(`And` + 1))", "Distributed('c', 'app', 't', cityHash64(And + 1))", False),
        ("Distributed(c, app, t, cityHash64(`And` + 1))", "Distributed('c', 'app', 't', cityHash64(and + 1))", True),
        ("Distributed(c, app, t, if(`And` > 1, 1, 0))", "Distributed('c', 'app', 't', if(And > 1, 1, 0))", False),
        ("Distributed(c, app, t, if(And > 1, 1, 0))", "Distributed('c', 'app', 't', if(and > 1, 1, 0))", True),
        ("Distributed(c, app, t, `And` AND `and`)", "Distributed('c', 'app', 't', And AND and)", False),
        ("Distributed(c, app, t, `and` AND `And`)", "Distributed('c', 'app', 't', And AND and)", True),
        ("Distributed(c, app, t, cityHash64(`cube` + 1))", "Distributed('c', 'app', 't', cityHash64(cube + 1))", False),
        ("Distributed(c, app, t, cityHash64(`select` + 1))", "Distributed('c', 'app', 't', cityHash64(`select` + 1))", False),
        ("Distributed(c, app, t, cityHash64(`my v` + 1))", "Distributed('c', 'app', 't', cityHash64(`my v` + 1))", False),
        ("Distributed(c, app, t, cityHash64(`true` + 1))", "Distributed('c', 'app', 't', cityHash64(true + 1))", True),
    ],
)
def test_table_shape_engine_quoting(expected_engine: str, actual_engine: str, mismatch: bool) -> None:
    detail = compare_table_shape(_t(engine=expected_engine), _it(engine=actual_engine))
    assert (detail is not None and detail.engine_mismatch) is mismatch


def test_table_shape_detects_order_by_mismatch() -> None:
    detail = compare_table_shape(_t(order_by=["id", "ts"]), _it(order_by="(id)"))
    assert detail is not None
    assert "order_by_mismatch" in detail.reason_codes


def test_table_shape_detects_partition_by_mismatch() -> None:
    detail = compare_table_shape(
        _t(partition_by="toYYYYMM(ts)"), _it(partition_by="toYear(ts)")
    )
    assert detail is not None
    assert "partition_by_mismatch" in detail.reason_codes


def test_table_shape_detects_ttl_mismatch() -> None:
    detail = compare_table_shape(_t(ttl="ts + INTERVAL 7 DAY"), _it(ttl=None))
    assert detail is not None
    assert "ttl_mismatch" in detail.reason_codes


def test_table_shape_detects_index_mismatch() -> None:
    expected_idx = SkipIndexMinmax(name="idx_x", expression="x", granularity=8192)
    actual_idx = SkipIndexBloomFilter(
        name="idx_x", expression="x", granularity=8192, false_positive_rate=0.01
    )
    detail = compare_table_shape(
        _t(indexes=[expected_idx]), _it(indexes=[actual_idx])
    )
    assert detail is not None
    assert "index_mismatch" in detail.reason_codes


def test_table_shape_ignores_stored_enclosing_index_parens() -> None:
    expected_idx = SkipIndexMinmax(name="idx_x", expression="lower(x)", granularity=1)
    stored_idx = SkipIndexMinmax(name="idx_x", expression="(lower(x))", granularity=1)
    assert compare_table_shape(_t(indexes=[expected_idx]), _it(indexes=[stored_idx])) is None


# A schema may write more than one pair (``((s))``); ObsessionDB keeps the one
# chkit renders and stock ClickHouse none, so every enclosing pair is peeled,
# quote-aware (#512).
@pytest.mark.parametrize(
    ("declared", "stored"),
    [
        ("((lower(a)))", "lower(a)"),
        ("((lower(a)))", "(lower(a))"),
        ("(a = ')(')", "a = ')('"),
        ("((a, b))", "a, b"),
    ],
)
def test_table_shape_peels_every_enclosing_index_paren(declared: str, stored: str) -> None:
    expected_idx = SkipIndexMinmax(name="idx_x", expression=declared, granularity=1)
    stored_idx = SkipIndexMinmax(name="idx_x", expression=stored, granularity=1)
    assert compare_table_shape(_t(indexes=[expected_idx]), _it(indexes=[stored_idx])) is None
    changed_idx = SkipIndexMinmax(name="idx_x", expression=f"({stored}) || 'x'", granularity=1)
    detail = compare_table_shape(_t(indexes=[expected_idx]), _it(indexes=[changed_idx]))
    assert detail is not None
    assert "index_mismatch" in detail.reason_codes


def test_index_paren_peel_reads_heredocs_as_strings() -> None:
    expected_idx = SkipIndexMinmax(
        name="idx_x", expression="((equals(x, $$($$)) OR (equals(x, $$)$$)))", granularity=1
    )
    stored_idx = SkipIndexMinmax(
        name="idx_x", expression="equals(x, '(') OR equals(x, ')')", granularity=1
    )
    fragments = collect_table_sql_fragments(_t(indexes=[expected_idx]), _it(indexes=[stored_idx]))
    assert "(equals(x, $$($$)) OR (equals(x, $$)$$))" in fragments.expressions


def test_table_shape_keeps_parens_that_do_not_enclose_the_expression() -> None:
    expected_idx = SkipIndexMinmax(name="idx_x", expression="a || b", granularity=1)
    stored_idx = SkipIndexMinmax(name="idx_x", expression="(a) || (b)", granularity=1)
    detail = compare_table_shape(_t(indexes=[expected_idx]), _it(indexes=[stored_idx]))
    assert detail is not None
    assert "index_mismatch" in detail.reason_codes


def test_table_shape_detects_setting_mismatch() -> None:
    detail = compare_table_shape(
        _t(settings={"index_granularity": 8192}),
        _it(settings={"index_granularity": "4096"}),
    )
    assert detail is not None
    assert "setting_mismatch" in detail.reason_codes


def test_table_shape_detects_projection_mismatch() -> None:
    detail = compare_table_shape(
        _t(projections=[ProjectionDefinition(name="p", query="SELECT * ORDER BY id")]),
        _it(projections=[ProjectionDefinition(name="p", query="SELECT * ORDER BY ts")]),
    )
    assert detail is not None
    assert "projection_mismatch" in detail.reason_codes


def test_table_shape_index_only_projection_clean_regardless_of_parens() -> None:
    detail = compare_table_shape(
        _t(
            projections=[
                ProjectionDefinition(name="p", index="(receiver, sender)", type="basic")
            ]
        ),
        _it(
            projections=[
                ProjectionDefinition(name="p", index="receiver, sender", type="basic")
            ]
        ),
    )
    assert detail is None


def test_table_shape_detects_index_projection_type_mismatch() -> None:
    detail = compare_table_shape(
        _t(projections=[ProjectionDefinition(name="p", index="id", type="basic")]),
        _it(projections=[ProjectionDefinition(name="p", index="id", type="other")]),
    )
    assert detail is not None
    assert "projection_mismatch" in detail.reason_codes


def test_table_shape_detects_select_vs_index_projection_mismatch() -> None:
    detail = compare_table_shape(
        _t(projections=[ProjectionDefinition(name="p", query="SELECT id")]),
        _it(projections=[ProjectionDefinition(name="p", index="id", type="basic")]),
    )
    assert detail is not None
    assert "projection_mismatch" in detail.reason_codes


# ---------- column expressions ----------


def _changed_columns(expected: ColumnDefinition, actual: ColumnDefinition) -> list[str] | None:
    id_ = ColumnDefinition(name="id", type="UInt64")
    detail = compare_table_shape(_t(columns=[id_, expected]), _it(columns=[id_, actual]))
    return None if detail is None else detail.changed_columns


def test_table_shape_compares_an_unlexable_default_instead_of_raising() -> None:
    msg = ColumnDefinition(name="msg", type="String", default="fn:concat(a)")
    assert _changed_columns(msg.model_copy(update={"default": "fn:concat(a"}), msg) == ["msg"]


def test_table_shape_default_value_of_type_name_matches_bare_column_only_when_ephemeral() -> None:
    raw = ColumnDefinition(name="raw", type="Int64", default_kind="EPHEMERAL")
    for literal in ["Int64", "BIGINT"]:
        explicit = raw.model_copy(update={"default": f"fn:defaultValueOfTypeName( '{literal}' )"})
        assert _changed_columns(explicit, raw) is None
    zero = ColumnDefinition(name="zero", type="Int64", default_kind="MATERIALIZED")
    materialized = zero.model_copy(update={"default": "fn:defaultValueOfTypeName('Int64')"})
    assert _changed_columns(materialized, zero) == ["zero"]


# #409 (port of #275): introspection unwraps Nullable(T) into type=T plus
# nullable=True, so an inline Nullable type matches it.
def test_table_shape_equates_inline_nullable_types_with_the_introspected_nullable_property() -> None:
    for type_ in ["String", "DateTime64(3, 'UTC')", "Decimal(12, 3)"]:
        inline = ColumnDefinition(name="value", type=f"Nullable({type_})")
        prop = ColumnDefinition(name="value", type=type_, nullable=True)
        assert _changed_columns(inline, prop) is None
        assert _changed_columns(prop, inline) is None
        assert _changed_columns(prop, prop) is None


def test_table_shape_equates_nullable_low_cardinality_with_the_stored_type() -> None:
    stored = ColumnDefinition(name="value", type="LowCardinality(Nullable(String))")
    prop = ColumnDefinition(name="value", type="LowCardinality(String)", nullable=True)
    assert _changed_columns(prop, stored) is None
    assert _changed_columns(stored, prop) is None


def test_table_shape_preserves_real_type_nullability_and_wrapper_differences() -> None:
    def col(type_: str) -> ColumnDefinition:
        return ColumnDefinition(name="value", type=type_)

    def nullable(type_: str) -> ColumnDefinition:
        return ColumnDefinition(name="value", type=type_, nullable=True)

    differences = [
        (col("Nullable(String)"), col("String")),
        (col("String"), nullable("String")),
        (col("Nullable(String)"), nullable("UInt64")),
        (nullable("Nullable(String)"), nullable("String")),
        (col("Array(Nullable(String))"), col("Array(String)")),
    ]
    for expected, actual in differences:
        id_ = ColumnDefinition(name="id", type="UInt64")
        detail = compare_table_shape(_t(columns=[id_, expected]), _it(columns=[id_, actual]))
        assert detail is not None
        assert detail.changed_columns == ["value"]
        assert detail.reason_codes == ["changed_column"]
        assert _changed_columns(actual, expected) == ["value"]


def test_table_shape_keeps_defaults_comments_and_default_kinds_in_nullable_comparisons() -> None:
    expected = ColumnDefinition(name="value", type="Nullable(String)", default="a", comment="original")
    actual = ColumnDefinition(
        name="value", type="String", nullable=True, default="'a'", comment="original"
    )
    assert _changed_columns(expected, actual) is None
    for column in [
        actual.model_copy(update={"default": "'b'"}),
        actual.model_copy(update={"comment": "changed"}),
        actual.model_copy(update={"default_kind": "MATERIALIZED"}),
    ]:
        assert _changed_columns(expected, column) == ["value"]


# ---------- compare_view_shape (#382) ----------


class _FormatCanonicalizer:
    """Stand-in for ClickHouse's formatter: spaces after commas, ``!=`` spaced."""

    def __init__(self, *, queries: bool = True) -> None:
        self._queries = queries

    @staticmethod
    def _format(fragment: str) -> str:
        return re.sub(r"\s*!=\s*", " != ", re.sub(r"\s*,\s*", ", ", fragment)).strip()

    def expression(self, fragment: str) -> str | None:
        return self._format(fragment)

    def query(self, fragment: str) -> str | None:
        return self._format(fragment) if self._queries else None


_DAILY_REVENUE = view(
    database="app",
    name="daily_revenue",
    as_="SELECT day,sum(amount) AS revenue FROM orders GROUP BY day",
)
_ORDERS_MV = materialized_view(
    database="app",
    name="orders_mv",
    to={"database": "app", "name": "orders_by_day"},
    as_="SELECT day, amount FROM orders WHERE status!='Refunded'",
)


def _live_view(query: str, to: tuple[str, str] | None = None) -> IntrospectedView:
    kind: Literal["view", "materialized_view"] = "view" if to is None else "materialized_view"
    return IntrospectedView(kind=kind, database="app", name="v", query=query, to=to)


def test_view_query_reformatted_and_qualified_with_session_database_reads_clean() -> None:
    live = _live_view("SELECT day, sum(amount) AS revenue FROM app.orders GROUP BY day")
    assert compare_view_shape(_DAILY_REVENUE, live, "app", _FormatCanonicalizer()) == []


def test_view_literal_space_change_drifts_against_a_collapsed_snapshot() -> None:
    old = "SELECT 'a b' AS label"
    live = "SELECT 'a  b' AS label"
    expected = view(database="app", name="v", as_=old)
    actual = _live_view(live)
    queries = collect_view_sql_queries(expected, actual)
    assert queries == [old, live]
    formatted = MapSqlCanonicalizer(expressions={}, queries={q: q for q in queries})
    assert compare_view_shape(expected, actual, "app", formatted) == [
        ObjectDriftDetail(code="query_mismatch", object="app.v", expected=old, actual=live)
    ]


def test_view_query_qualified_with_another_database_drifts() -> None:
    live = _live_view("SELECT day, sum(amount) AS revenue FROM other.orders GROUP BY day")
    assert compare_view_shape(_DAILY_REVENUE, live, "app", _FormatCanonicalizer()) == [
        ObjectDriftDetail(
            code="query_mismatch",
            object="app.daily_revenue",
            expected="SELECT day, sum(amount) AS revenue FROM orders GROUP BY day",
            actual="SELECT day, sum(amount) AS revenue FROM other.orders GROUP BY day",
        )
    ]


def test_materialized_view_with_extra_where_drifts() -> None:
    live = _live_view(
        "SELECT day, amount FROM app.orders WHERE status != 'Refunded' AND amount > 0",
        ("app", "orders_by_day"),
    )
    drift = compare_view_shape(_ORDERS_MV, live, "app", _FormatCanonicalizer())
    assert [(d.code, d.object) for d in drift] == [("query_mismatch", "app.orders_mv")]


def test_materialized_view_writing_to_another_target_drifts() -> None:
    live = _live_view(
        "SELECT day, amount FROM app.orders WHERE status != 'Refunded'", ("app", "orders_by_week")
    )
    assert compare_view_shape(_ORDERS_MV, live, "app", _FormatCanonicalizer()) == [
        ObjectDriftDetail(
            code="target_mismatch",
            object="app.orders_mv",
            expected="app.orders_by_day",
            actual="app.orders_by_week",
        )
    ]


def test_view_query_that_cannot_be_formatted_is_not_compared() -> None:
    live = _live_view("SELECT something else entirely")
    assert compare_view_shape(_DAILY_REVENUE, live, "app") == []
    unformattable = _FormatCanonicalizer(queries=False)
    assert compare_view_shape(_DAILY_REVENUE, live, "app", unformattable) == []
    empty = MapSqlCanonicalizer(expressions={}, queries={})
    assert compare_view_shape(_DAILY_REVENUE, live, "app", empty) == []


def test_view_query_in_which_clickhouse_hid_a_secret_is_not_compared() -> None:
    remote_view = view(
        database="app",
        name="remote_one",
        as_="SELECT * FROM remote('127.0.0.1', system.one, 'default', 'chkit-ci')",
    )
    live = _live_view("SELECT * FROM remote('127.0.0.1', system.one, 'default', '[HIDDEN]')")
    assert collect_view_sql_queries(remote_view, live) == []
    assert compare_view_shape(remote_view, live, "app", _FormatCanonicalizer()) == []


def test_materialized_view_recreated_with_an_inner_table_drifts() -> None:
    live = IntrospectedView(
        kind="materialized_view",
        database="app",
        name="orders_mv",
        query="SELECT day, amount FROM app.orders WHERE status != 'Refunded'",
        to=None,
    )
    assert compare_view_shape(_ORDERS_MV, live, "app", _FormatCanonicalizer()) == [
        ObjectDriftDetail(
            code="target_mismatch", object="app.orders_mv", expected="app.orders_by_day", actual=""
        )
    ]


def test_view_query_strips_only_a_database_qualifier_in_front_of_a_name() -> None:
    expected = view(database="app", name="v", as_="SELECT app, 'app.x', t.app.c FROM `app`.t")
    live = _live_view("SELECT app, 'app.x', t.app.c FROM t")
    assert compare_view_shape(expected, live, "app", _FormatCanonicalizer()) == []


def test_view_query_strips_the_session_database_clickhouse_adds_to_a_dictionary_name() -> None:
    expected = view(
        database="app",
        name="v",
        as_="SELECT id, dictGet('users', 'name', id) AS n, dictHas('users', id) AS h FROM t",
    )
    live = _live_view(
        "SELECT id, dictGet('app.users', 'name', id) AS n, dictHas('app.users', id) AS h FROM app.t"
    )
    assert compare_view_shape(expected, live, "app", _FormatCanonicalizer()) == []
    elsewhere = _live_view(
        "SELECT id, dictGet('other.users', 'name', id) AS n, dictHas('app.users', id) AS h FROM t"
    )
    drift = compare_view_shape(expected, elsewhere, "app", _FormatCanonicalizer())
    assert [d.code for d in drift] == ["query_mismatch"]


# ---------- compare_dictionary_shape SOURCE (#492) ----------
# Without a canonicalizer, compare_dictionary_shape compares only SOURCE.


def _with_source(source: str) -> DictionaryDefinition:
    return dictionary(
        database="app",
        name="rates",
        attributes=[{"name": "id", "type": "UInt64"}],
        primary_key=["id"],
        source=source,
        layout="FLAT()",
        lifetime="0",
    )


def _live_dictionary(source: str) -> IntrospectedDictionary:
    return IntrospectedDictionary(
        database="app",
        name="rates",
        create_query=(
            f"CREATE DICTIONARY app.rates (`id` UInt64) PRIMARY KEY id SOURCE({source}) "
            "LIFETIME(MIN 0 MAX 0) LAYOUT(FLAT())"
        ),
    )


def _compare(expected: DictionaryDefinition, live: IntrospectedDictionary) -> list[ObjectDriftDetail]:
    return compare_dictionary_shape(expected, collect_dictionary_sql_queries(expected, live))


_HTTP = _with_source(
    "http(url 'https://u:url-secret@example.com/a.tsv' format 'TSV' "
    "credentials(user 'u' password 'pw-secret') "
    "headers(header(name 'X-Token' value 'tok-secret')))"
)
_MONGO = _with_source("mongodb(uri 'mongodb://u:uri-secret@h:27017/db' collection 'c')")
_HTTP_TAIL = "FORMAT 'TSV' CREDENTIALS (USER 'u' PASSWORD '[HIDDEN]') HEADERS ('[HIDDEN]'))"


def test_dictionary_source_values_clickhouse_hides_read_clean_in_any_case_and_spacing() -> None:
    stored_26 = f"HTTP(URL 'https://u:url-secret@example.com/a.tsv' {_HTTP_TAIL}"
    stored_later = f"HTTP(URL 'https://[HIDDEN]@example.com/a.tsv' {_HTTP_TAIL}"
    assert _compare(_HTTP, _live_dictionary(stored_26)) == []
    assert _compare(_HTTP, _live_dictionary(stored_later)) == []
    for uri in ("mongodb://u:[HIDDEN]@h:27017/db", "mongodb://[HIDDEN]@h:27017/db"):
        live = _live_dictionary(f"MONGODB(URI '{uri}' COLLECTION 'c')")
        assert _compare(_MONGO, live) == []


def test_dictionary_source_with_a_changed_url_drifts_and_shows_no_schema_secret() -> None:
    changed = _live_dictionary(f"HTTP(URL 'https://u:url-secret@example.com/b.tsv' {_HTTP_TAIL}")
    assert _compare(_HTTP, changed) == [
        ObjectDriftDetail(
            code="source_mismatch",
            object="app.rates",
            expected=f"HTTP(URL 'https://[HIDDEN]@example.com/a.tsv' {_HTTP_TAIL}",
            actual=f"HTTP(URL 'https://[HIDDEN]@example.com/b.tsv' {_HTTP_TAIL}",
        )
    ]


def test_dictionary_source_with_a_value_no_rule_explains_is_not_compared() -> None:
    expected = _with_source("CLICKHOUSE(TABLE 'users' NAMED_SECRET 'x')")
    live = _live_dictionary("CLICKHOUSE(TABLE 'users_v2' NAMED_SECRET '[HIDDEN]')")
    assert _compare(expected, live) == []


def test_dictionary_source_hides_every_secret_key_also_those_26_3_stores_in_clear() -> None:
    odbc = _with_source("odbc(connection_string 'DSN=x;UID=u;PWD=odbc-secret' table 't')")
    live = _live_dictionary("ODBC(CONNECTION_STRING 'DSN=x;UID=u;PWD=odbc-secret' TABLE 't2')")
    assert _compare(odbc, live) == [
        ObjectDriftDetail(
            code="source_mismatch",
            object="app.rates",
            expected="ODBC(CONNECTION_STRING '[HIDDEN]' TABLE 't')",
            actual="ODBC(CONNECTION_STRING '[HIDDEN]' TABLE 't2')",
        )
    ]
    mysql = _with_source("mysql(user 'u' password 'pw' ssl_key_passphrase 'kp-secret' table 't')")
    stored = "MYSQL(USER 'u' PASSWORD '[HIDDEN]' SSL_KEY_PASSPHRASE 'kp-secret' TABLE 't')"
    assert _compare(mysql, _live_dictionary(stored)) == []


def test_dictionary_source_with_a_function_call_value_is_not_compared() -> None:
    current = _with_source(
        "clickhouse(db currentDatabase() table 'users' user 'default' password 'pw-secret')"
    )
    stored = "CLICKHOUSE(DB 'default' TABLE 'users_v2' USER 'default' PASSWORD '[HIDDEN]')"
    assert _compare(current, _live_dictionary(stored)) == []


def test_dictionary_source_keys_in_another_order_read_clean() -> None:
    prices = _with_source("clickhouse(table 'prices' db 'v492')")
    assert _compare(prices, _live_dictionary("CLICKHOUSE(DB 'v492' TABLE 'prices')")) == []
    changed = _live_dictionary("CLICKHOUSE(DB 'v492' TABLE 'prices_v2')")
    assert [d.code for d in _compare(prices, changed)] == ["source_mismatch"]


def test_dictionary_source_hides_the_values_of_secret_url_query_parameters() -> None:
    query = "?user=u&password=pw-secret&access_token=tok-secret&%73ig=sig-secret&design=a"
    hidden = "?user=u&password=[HIDDEN]&access_token=[HIDDEN]&%73ig=[HIDDEN]&design=a"
    url_source = _with_source(f"http(url 'http://h/data{query}' format 'TSV')")
    master = _live_dictionary(f"HTTP(URL 'http://h/data{hidden}' FORMAT 'TSV')")
    assert _compare(url_source, master) == []
    changed = _live_dictionary(f"HTTP(URL 'http://h/data2{query}' FORMAT 'TSV')")
    assert _compare(url_source, changed) == [
        ObjectDriftDetail(
            code="source_mismatch",
            object="app.rates",
            expected=f"HTTP(URL 'http://h/data{hidden}' FORMAT 'TSV')",
            actual=f"HTTP(URL 'http://h/data2{hidden}' FORMAT 'TSV')",
        )
    ]


def test_dictionary_source_escapes_in_a_string_compare_as_clickhouse_stores_them() -> None:
    query = _with_source(
        "clickhouse(query 'SELECT 1 AS id, ''x'' AS v\nFROM\tsystem.one WHERE s LIKE ''a\\%''')"
    )
    stored = (
        "CLICKHOUSE(QUERY 'SELECT 1 AS id, \\'x\\' AS v\\nFROM\\tsystem.one "
        "WHERE s LIKE \\'a\\\\%\\'')"
    )
    assert _compare(query, _live_dictionary(stored)) == []
    changed = stored.replace("system.one", "system.two")
    assert _compare(query, _live_dictionary(changed)) == [
        ObjectDriftDetail(code="source_mismatch", object="app.rates", expected=stored, actual=changed)
    ]


def test_dictionary_source_signed_number_is_a_value() -> None:
    replica = _with_source("clickhouse(table 'a' priority -1)")
    assert _compare(replica, _live_dictionary("CLICKHOUSE(TABLE 'a' PRIORITY -1)")) == []
    changed = _live_dictionary("CLICKHOUSE(TABLE 'b' PRIORITY -1)")
    assert [d.code for d in _compare(replica, changed)] == ["source_mismatch"]


def test_dictionary_source_with_unbalanced_parentheses_is_not_compared() -> None:
    extra_paren = _with_source("CLICKHOUSE(TABLE 'users'))")
    assert _compare(extra_paren, _live_dictionary("CLICKHOUSE(TABLE 'users_v2')")) == []


def test_a_source_in_a_quoted_name_never_sends_the_credentials_to_the_formatter(
    tmp_path: Path,
) -> None:
    source = "HTTP(URL 'https://user:fake-password@host/data?token=fake-token' FORMAT 'TSV')"
    create_query = (
        "CREATE DICTIONARY app.rates (`SOURCE(x)` UInt64) PRIMARY KEY `SOURCE(x)` "
        f"SOURCE({source}) LIFETIME(MIN 0 MAX 0) LAYOUT(FLAT())"
    )
    expected = dictionary(
        database="app",
        name="rates",
        attributes=[{"name": "SOURCE(x)", "type": "UInt64"}],
        primary_key=["SOURCE(x)"],
        source=source,
        layout="FLAT()",
        lifetime="0",
    )
    calls: list[tuple[object, ...]] = []

    class _Client:
        def query(self, *args: object, **kwargs: object) -> QueryResult:
            calls.append((*args, kwargs))
            sql = str(args[0])
            rows: list[dict[str, Any]] = []
            if "engine = 'Dictionary'" in sql:
                rows = [{"database": "app", "name": "rates", "create_table_query": create_query}]
            elif "formatQuerySingleLineOrNull" in sql:
                rows = [{"formatted": []}]
            elif "NOT startsWith(name, '_chkit_')" in sql:
                rows = [{"database": "app", "name": "rates", "engine": "Dictionary", "comment": ""}]
            return QueryResult(column_names=[], rows=rows)

        def command(self, *args: object, **kwargs: object) -> None:
            calls.append((*args, kwargs))

    snapshot = SnapshotV1.model_validate(
        {"version": 1, "generatedAt": "2026-01-01T00:00:00.000Z", "definitions": [expected]}
    )

    payload = build_drift_payload(
        client=_Client(), meta_dir=tmp_path, snapshot=snapshot, database=None
    )

    assert any("formatQuerySingleLineOrNull" in str(call[0]) for call in calls)
    sent = repr(calls)
    printed = repr(payload)
    for marker in ("fake-password", "fake-token", "user:"):
        assert marker not in sent
        assert marker not in printed


# #383: a codec added, removed or changed on the server is drift, while the
# forms ClickHouse fills in (ZSTD(1), LZ4HC(0), no DoubleDelta width, no FPC
# float size) are not.
def test_table_shape_compares_column_codecs_in_the_form_clickhouse_stores_them() -> None:
    column = ColumnDefinition(name="value", type="Float64")

    def schema(codec: object) -> ColumnDefinition:
        return ColumnDefinition.model_validate({"name": "value", "type": "Float64", "codec": codec})

    def live(compression_codec: str) -> ColumnDefinition:
        return column.model_copy(update={"codec": parse_codec(compression_codec)})

    assert _changed_columns(schema({"kind": "ZSTD"}), live("CODEC(ZSTD(1))")) is None
    assert _changed_columns(schema({"kind": "LZ4HC"}), live("CODEC(LZ4HC(0))")) is None
    assert _changed_columns(
        schema([
            {"kind": "DoubleDelta", "size": 8},
            {"kind": "FPC", "level": 12, "floatSize": 8},
            {"kind": "LZ4"},
        ]),
        live("CODEC(DoubleDelta, FPC(12), LZ4)"),
    ) is None
    assert _changed_columns(column, live("")) is None

    differences = [
        (schema({"kind": "ZSTD", "level": 3}), live("CODEC(LZ4)")),
        (column, live("CODEC(ZSTD(3))")),
        (schema({"kind": "ZSTD", "level": 3}), live("")),
        (schema([{"kind": "Delta", "size": 1}, {"kind": "LZ4"}]), live("CODEC(Delta(8), LZ4)")),
        (
            schema([{"kind": "FPC", "level": 12, "floatSize": 8}, {"kind": "LZ4"}]),
            live("CODEC(FPC(5), LZ4)"),
        ),
    ]
    for expected, actual in differences:
        assert _changed_columns(expected, actual) == ["value"]


# #466: what ClickHouse stores compares equal to what the schema declares.
def test_table_shape_compares_a_column_type_in_the_spacing_clickhouse_stores() -> None:
    pairs = [
        ("Decimal(10,2)", "Decimal(10, 2)"),
        ("DateTime64(3,'UTC')", "DateTime64(3, 'UTC')"),
        ("Map(String,UInt64)", "Map(String, UInt64)"),
        ("Tuple(a UInt8,b String)", "Tuple(a UInt8, b String)"),
        ("Enum8('a'=1,'b'=2)", "Enum8('a' = 1, 'b' = 2)"),
    ]
    for declared, stored in pairs:
        assert (
            _changed_columns(
                ColumnDefinition(name="value", type=declared),
                ColumnDefinition(name="value", type=stored),
            )
            is None
        )
    assert (
        _changed_columns(
            ColumnDefinition(name="value", type="Decimal(10,2)", nullable=True),
            ColumnDefinition(name="value", type="Decimal(10, 2)", nullable=True),
        )
        is None
    )
    label = _changed_columns(
        ColumnDefinition(name="value", type="Enum8('a b'=1)"),
        ColumnDefinition(name="value", type="Enum8('a  b' = 1)"),
    )
    assert label == ["value"]


def test_table_shape_compares_a_literal_default_by_value_as_generate_does() -> None:
    same: list[tuple[object, str]] = [
        (1e21, "1e21"),
        # ClickHouse stores ``9007199254740993.`` as the Float64 it reads.
        ("fn:9007199254740993.", "9007199254740992."),
        (2.0, "2."),
        ("it's", "'it\\'s'"),
        # The `)` inside the heredoc is text, so the outer pair still wraps it (#587).
        ("fn:($$a)$$)", "'a)'"),
    ]
    for declared, stored in same:
        expected = ColumnDefinition(name="value", type="Float64", default=declared)  # type: ignore[arg-type]
        actual = ColumnDefinition(name="value", type="Float64", default=stored)
        assert _changed_columns(expected, actual) is None
    changed: list[tuple[object, str]] = [
        ("fn:18446744073709551615", "18446744073709551614"),
        ("e", "'\\e'"),
    ]
    for declared, stored in changed:
        expected = ColumnDefinition(name="value", type="String", default=declared)  # type: ignore[arg-type]
        actual = ColumnDefinition(name="value", type="String", default=stored)
        assert _changed_columns(expected, actual) == ["value"]


def test_table_shape_takes_a_live_table_without_index_granularity_as_the_configured_default() -> (
    None
):
    expected = _t(settings={"index_granularity": 4096})
    assert compare_table_shape(expected, _it(), None, 4096) is None
    detail = compare_table_shape(expected, _it())
    assert detail is not None
    assert detail.setting_diffs == ["index_granularity"]
