"""A column named after a clause keyword in a table clause (#918).

ClickHouse stores column names unquoted in the table clauses, so ``ORDER BY
settings`` names a column. The parser reads a keyword as a clause start only
where ClickHouse does. Port of ``create-table-clause-keywords.test.ts``.
"""

from __future__ import annotations

from collections.abc import Callable

import pytest

from chkit.clickhouse.create_table_parser import (
    parse_engine_from_create_table_query,
    parse_order_by_from_create_table_query,
    parse_partition_by_from_create_table_query,
    parse_primary_key_from_create_table_query,
    parse_settings_from_create_table_query,
    parse_ttl_from_create_table_query,
    parse_unique_key_from_create_table_query,
)

KEYWORD_COLUMNS = [
    "settings", "ttl", "comment", "engine", "primary", "order", "partition",
    "unique", "sample", "key", "by", "and", "like", "from", "SETTINGS", "TTL",
]  # fmt: skip

COLUMN_CLAUSES: list[tuple[str, Callable[[str], str | None]]] = [
    ("PRIMARY KEY", parse_primary_key_from_create_table_query),
    ("ORDER BY", parse_order_by_from_create_table_query),
    ("PARTITION BY", parse_partition_by_from_create_table_query),
    ("UNIQUE KEY", parse_unique_key_from_create_table_query),
]

HEAD = "CREATE TABLE app.t (`k` UInt64) ENGINE = MergeTree "


def test_the_issue_example() -> None:
    query = f"{HEAD}ORDER BY settings SETTINGS index_granularity = 1024"
    assert parse_settings_from_create_table_query(query) == {"index_granularity": "1024"}
    assert parse_order_by_from_create_table_query(query) == "settings"


@pytest.mark.parametrize("column", KEYWORD_COLUMNS)
@pytest.mark.parametrize(("header", "parse"), COLUMN_CLAUSES)
def test_keyword_column_then_ttl_settings_and_comment(
    header: str, parse: Callable[[str], str | None], column: str
) -> None:
    query = (
        f"{HEAD}{header} {column} TTL d + INTERVAL 1 DAY "
        "SETTINGS index_granularity = 1024 COMMENT 'c'"
    )
    assert parse(query) == column
    assert parse_ttl_from_create_table_query(query) == "d + INTERVAL 1 DAY"
    assert parse_settings_from_create_table_query(query) == {"index_granularity": "1024"}
    assert parse_engine_from_create_table_query(query) == "MergeTree"


@pytest.mark.parametrize("column", KEYWORD_COLUMNS)
@pytest.mark.parametrize(("header", "parse"), COLUMN_CLAUSES)
def test_keyword_column_last_in_the_table(
    header: str, parse: Callable[[str], str | None], column: str
) -> None:
    assert parse(f"{HEAD}{header} {column}") == column


@pytest.mark.parametrize("column", KEYWORD_COLUMNS)
@pytest.mark.parametrize(("header", "parse"), COLUMN_CLAUSES)
def test_keyword_column_in_a_tuple_or_list(
    header: str, parse: Callable[[str], str | None], column: str
) -> None:
    tail = " SETTINGS index_granularity = 1"
    assert parse(f"{HEAD}{header} (a, {column}){tail}") == f"(a, {column})"
    assert parse(f"{HEAD}{header} a, {column}{tail}") == f"a, {column}"


def test_the_keyword_columns_of_every_clause_side_by_side() -> None:
    query = (
        f"{HEAD}PARTITION BY settings ORDER BY ttl PRIMARY KEY comment SAMPLE BY settings "
        "UNIQUE KEY ttl TTL settings + INTERVAL 1 DAY SETTINGS index_granularity = 8192 "
        "COMMENT 'ok'"
    )
    assert parse_partition_by_from_create_table_query(query) == "settings"
    assert parse_order_by_from_create_table_query(query) == "ttl"
    assert parse_primary_key_from_create_table_query(query) == "comment"
    assert parse_unique_key_from_create_table_query(query) == "ttl"
    assert parse_ttl_from_create_table_query(query) == "settings + INTERVAL 1 DAY"
    assert parse_settings_from_create_table_query(query) == {"index_granularity": "8192"}


def test_order_by_order_primary_key_primary() -> None:
    query = f"{HEAD}ORDER BY order PRIMARY KEY primary"
    assert parse_order_by_from_create_table_query(query) == "order"
    assert parse_primary_key_from_create_table_query(query) == "primary"


def test_a_keyword_column_after_a_binary_operator_is_not_a_clause() -> None:
    query = f"{HEAD}ORDER BY a + settings SETTINGS index_granularity = 1"
    assert parse_order_by_from_create_table_query(query) == "a + settings"
    assert parse_settings_from_create_table_query(query) == {"index_granularity": "1"}


def test_a_keyword_column_in_a_ttl_expression() -> None:
    query = (
        f"{HEAD}ORDER BY k TTL d + INTERVAL 1 DAY DELETE WHERE settings = 1 "
        "SETTINGS index_granularity = 1"
    )
    assert (
        parse_ttl_from_create_table_query(query) == "d + INTERVAL 1 DAY DELETE WHERE settings = 1"
    )
    assert parse_settings_from_create_table_query(query) == {"index_granularity": "1"}


# Table options as ClickHouse 26.3 and 26.12 print them.
@pytest.mark.parametrize(
    ("order_by", "ttl"),
    [
        ("NOT ttl", "d + toIntervalDay(1)"),
        ("k IS DISTINCT FROM ttl", "d + toIntervalDay(1)"),
        ("k IS DISTINCT FROM and", "d + toIntervalDay(1)"),
        ("k IS DISTINCT FROM or", "d + toIntervalDay(1)"),
        ("a AND ttl", "d + toIntervalDay(ttl)"),
        (
            "engine = 1",
            "d + toIntervalDay(1) GROUP BY settings, ttl SET v = max(v), comment = any(comment)",
        ),
        (
            "t.settings",
            "d + toIntervalDay(1) RECOMPRESS CODEC(ZSTD(3)), d + toIntervalDay(2) WHERE settings",
        ),
        ("tags[1]", "d + toIntervalDay(1) WHERE a IN (SELECT 1 SETTINGS max_threads = 1)"),
        (
            "comment LIKE 'x; SETTINGS a = 1'",
            r"d + toIntervalDay(1) WHERE comment = 'it\'s; TTL'",
        ),
    ],
)
def test_clauses_as_clickhouse_prints_them(order_by: str, ttl: str) -> None:
    query = (
        f"{HEAD}ORDER BY {order_by} TTL {ttl} SETTINGS index_granularity = 1024 COMMENT 'c;d'"
    )
    assert parse_order_by_from_create_table_query(query) == order_by
    assert parse_ttl_from_create_table_query(query) == ttl
    assert parse_settings_from_create_table_query(query) == {"index_granularity": "1024"}


def test_quoted_names_and_text_are_never_clauses() -> None:
    query = (
        f"{HEAD}ORDER BY `settings` /* ORDER BY x */ -- SETTINGS a = 1\n"
        "SETTINGS index_granularity = 1 COMMENT 'ORDER BY foo SETTINGS a = 1 TTL x'"
    )
    assert parse_order_by_from_create_table_query(query) == "`settings`"
    assert parse_settings_from_create_table_query(query) == {"index_granularity": "1"}
    assert parse_ttl_from_create_table_query(query) is None


def test_a_settings_column_in_a_projection_query_does_not_change_the_table_clauses() -> None:
    query = (
        "CREATE TABLE app.t (`settings` UInt64, PROJECTION p (SELECT settings ORDER BY settings)) "
        "ENGINE = MergeTree ORDER BY settings SETTINGS index_granularity = 1024"
    )
    assert parse_order_by_from_create_table_query(query) == "settings"
    assert parse_settings_from_create_table_query(query) == {"index_granularity": "1024"}


def test_a_trailing_subscript_does_not_swallow_the_next_clause() -> None:
    query = f"{HEAD}ORDER BY tags[1] SETTINGS index_granularity = 8192"
    assert parse_order_by_from_create_table_query(query) == "tags[1]"
    assert parse_settings_from_create_table_query(query) == {"index_granularity": "8192"}


def test_a_map_subscript_in_partition_by_ends_before_order_by() -> None:
    query = f"{HEAD}PARTITION BY m['env'] ORDER BY id"
    assert parse_partition_by_from_create_table_query(query) == "m['env']"
    assert parse_order_by_from_create_table_query(query) == "id"


def test_a_keyword_inside_a_subscript_is_not_a_clause() -> None:
    query = f"{HEAD}ORDER BY m['settings'] SETTINGS index_granularity = 8192"
    assert parse_order_by_from_create_table_query(query) == "m['settings']"
    assert parse_settings_from_create_table_query(query) == {"index_granularity": "8192"}
