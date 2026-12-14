"""Settings keys in schema definitions and previous snapshots."""

from __future__ import annotations

import pytest

from chkit.core.model import (
    ChxValidationError,
    MaterializedViewRefresh,
    SchemaDefinition,
    TableRef,
    dictionary,
    materialized_view,
    table,
)
from chkit.core.planner import plan_diff
from chkit.core.validate import validate_definitions

INVALID_KEYS = [
    "a..b", ".a", "a.", "`a` /* comment */", "`a b`", "`a`.`b`",
    "merge_with_ttl_timeout = 3600, flatten_nested",
    "flatten_nested -- x", "flatten_nested /* x", "\u1680flatten_nested",
    "", "1name", "name\n", r"`flatten\x6Znested`",
]
QUOTED_KEYS = ["`region`", '"region"', "“region”", r"`\x72egion`"]

EVENTS = table(
    database="d", name="t", engine="MergeTree",
    columns=[{"name": "id", "type": "UInt64"}],
    primary_key=["id"], order_by=["id"],
)


def definitions(key: str) -> list[SchemaDefinition]:
    settings: dict[str, str | int | float] = {key: 0}
    return [
        EVENTS.model_copy(update={"settings": settings}),
        materialized_view(
            database="d", name="mv",
            to=TableRef(database="d", name="t"),
            as_="SELECT 1 AS id",
            refresh=MaterializedViewRefresh(every="1 HOUR", settings=settings),
        ),
        dictionary(
            database="d", name="dict",
            attributes=[{"name": "id", "type": "UInt64"}],
            primary_key=["id"],
            source="CLICKHOUSE(TABLE 't')",
            layout="HASHED()", lifetime="300", settings=settings,
        ),
    ]


@pytest.mark.parametrize("key", INVALID_KEYS + QUOTED_KEYS)
def test_rejects_invalid_keys_in_schemas_and_snapshots(key: str) -> None:
    defs = definitions(key)
    hint = "Write it as region." if key in QUOTED_KEYS else "Use a plain or dotted setting name."
    assert [(issue.code, issue.message) for issue in validate_definitions(defs)] == [
        ("invalid_setting_key", f'{obj} has invalid settings key "{key}". {hint}')
        for obj in ("table:d.t", "materialized_view:d.mv", "dictionary:d.dict")
    ]
    with pytest.raises(ChxValidationError):
        plan_diff([], defs)
    with pytest.raises(ChxValidationError) as error:
        plan_diff(defs, [EVENTS])
    assert error.value.issues[0].code == "invalid_setting_key"
    assert "chkit/meta/snapshot.json" in error.value.issues[0].message


@pytest.mark.parametrize("key", ["custom_example.region", "_Setting2", "flatten_nested"])
def test_accepts_setting_name_on_each_object(key: str) -> None:
    assert validate_definitions(definitions(key)) == []


def test_adds_and_resets_constructor_as_an_ordinary_setting() -> None:
    new = EVENTS.model_copy(update={"settings": {"constructor": 1}})
    assert [op.sql for op in plan_diff([EVENTS], [new]).operations] == [
        "ALTER TABLE d.t MODIFY SETTING constructor = 1;"
    ]
    assert [op.sql for op in plan_diff([new], [EVENTS]).operations] == [
        "ALTER TABLE d.t RESET SETTING constructor;"
    ]
