"""An older snapshot has whitespace in quoted TTL values collapsed to one space (#918)."""

from __future__ import annotations

import pytest

from chkit.core.canonical import canonicalize_definitions
from chkit.core.model import SchemaDefinition, TableDefinition, table
from chkit.core.planner import plan_diff
from chkit.core.sql import render_alter_modify_ttl, to_create_sql
from chkit.core.sql_normalizer import escape_quoted_whitespace
from chkit.core.validate import validate_quoted_whitespace_changes


def _events(ttl: str, **options: object) -> list[SchemaDefinition]:
    definition = table(
        **{  # type: ignore[arg-type]
            "database": "app",
            "name": "events",
            "engine": "MergeTree",
            "order_by": ["d"],
            "columns": [{"name": "d", "type": "Date"}, {"name": "a b", "type": "String"}],
            "ttl": f"d + INTERVAL 1 DAY DELETE WHERE {ttl}",
            **options,
        }
    )
    return canonicalize_definitions([definition])


def _codes(previous: list[SchemaDefinition], next_: list[SchemaDefinition]) -> list[str]:
    return [issue.code for issue in validate_quoted_whitespace_changes(previous, next_)]


@pytest.mark.parametrize("gap", ["  ", "\t", "\n", "\r", "\r\n", "\u00a0"])
def test_raw_whitespace_that_matches_a_collapsed_value_is_ambiguous(gap: str) -> None:
    assert _codes(_events("s = 'a b'"), _events(f"s = 'a{gap}b' AND d > 1")) == [
        "ambiguous_ttl_whitespace"
    ]


@pytest.mark.parametrize(
    ("previous", "next_"),
    [
        ("s = 'a b'", "s  =  'a b'"),
        ("s = 'a b'", r"s = 'a\x20\x20b'"),
        ("s = 'a b'", r"s = 'a\r\nb'"),
        ("s = 'a b'", "s = 'a  c'"),
        ("s = 'a  b'", "s = 'a b'"),
        ("s = 'a  b'", "s = 'a  b' AND d > 1"),
    ],
)
def test_escaped_or_unrelated_changes_are_not_ambiguous(previous: str, next_: str) -> None:
    assert _codes(_events(previous), _events(next_)) == []


def test_a_renamed_table_is_checked_against_its_old_definition() -> None:
    renamed = _events("`a  b` = ''", name="archive", renamed_from={"name": "events"})
    assert _codes(_events("`a b` = ''"), renamed) == ["ambiguous_ttl_whitespace"]
    assert _codes(_events("`a b` = ''", name="other"), renamed) == []


def test_a_raw_cr_is_escaped_only_in_the_sql() -> None:
    key = "concat(s, 'a\rb')"
    [definition] = _events("s = 'a\rb'", order_by=[key], unique_key=[key])
    assert isinstance(definition, TableDefinition)
    assert (definition.order_by, definition.unique_key) == ([key], [key])
    sql = to_create_sql(definition)
    for clause in ("PRIMARY KEY (concat(s, ", "ORDER BY (concat(s, ", "UNIQUE KEY (concat(s, ", "WHERE s = "):
        assert rf"{clause}'a\rb'" in sql
    assert r"s = 'a\rb'" in render_alter_modify_ttl(definition, definition.ttl)


def _planned(previous: list[SchemaDefinition], next_: list[SchemaDefinition]) -> list[str]:
    return [operation.type for operation in plan_diff(previous, next_).operations]


@pytest.mark.parametrize(
    ("written", "pulled"), [("a  b", r"a\x20\x20b"), ("a\nb", r"a\nb"), ("a\rb", r"a\rb")]
)
def test_a_pulled_ttl_that_only_escapes_the_same_value_plans_nothing(
    written: str, pulled: str
) -> None:
    before = _events(f"s = '{written}'")
    assert _planned(before, _events(f"s = '{pulled}'")) == []
    for edited in ("s = 'a b'", f"s = '{pulled} '", f"S = '{pulled}'", f"s != '{pulled}'"):
        assert _planned(before, _events(edited)) == ["alter_table_modify_ttl"]


def test_a_cast_keeps_its_exact_spelling_in_the_ttl_comparison() -> None:
    assert _planned(_events("s = 'a  b'::String"), _events(r"s = 'a\x20\x20b'::String")) == [
        "alter_table_modify_ttl"
    ]


def test_a_pulled_key_that_only_escapes_a_raw_cr_plans_nothing() -> None:
    before = _events("s = ''", order_by=["concat(s, 'a\rb')"])
    assert _planned(before, _events("s = ''", order_by=[r"concat(s, 'a\rb')"])) == []
    for edited in ("concat(s, 'a b')", r"concat(s, 'a\nb')", r"concat(s, 'a\r')"):
        assert _planned(before, _events("s = ''", order_by=[edited])) == [
            "drop_table",
            "create_table",
        ]


def test_pulled_whitespace_is_escaped_only_inside_quotes() -> None:
    assert (
        escape_quoted_whitespace("a  = 'b c  d\te\u00a0' AND `f  g`")
        == r"a  = 'b c\x20\x20d\x09e\xc2\xa0' AND `f\x20\x20g`"
    )
