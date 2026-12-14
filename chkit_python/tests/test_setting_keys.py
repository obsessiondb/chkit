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
    "`flatten_nested`",
    "merge_with_ttl_timeout = 3600, flatten_nested",
    "flatten_nested -- x",
    "flatten_nested /* x",
    "\u1680flatten_nested",
    "",
    "1name",
    "name\n",
    r"`flatten\x6Znested`",
]

EVENTS = table(
    database="d",
    name="t",
    engine="MergeTree",
    columns=[{"name": "id", "type": "UInt64"}],
    primary_key=["id"],
    order_by=["id"],
)


def definitions(key: str) -> list[SchemaDefinition]:
    settings: dict[str, str | int | float] = {key: 0}
    return [
        EVENTS.model_copy(update={"settings": settings}),
        materialized_view(
            database="d",
            name="mv",
            to=TableRef(database="d", name="t"),
            as_="SELECT 1 AS id",
            refresh=MaterializedViewRefresh(every="1 HOUR", settings=settings),
        ),
        dictionary(
            database="d",
            name="dict",
            attributes=[{"name": "id", "type": "UInt64"}],
            primary_key=["id"],
            source="CLICKHOUSE(TABLE 't')",
            layout="HASHED()",
            lifetime="300",
            settings=settings,
        ),
    ]


@pytest.mark.parametrize("key", INVALID_KEYS)
def test_rejects_invalid_setting_key_on_each_object(key: str) -> None:
    issues = validate_definitions(definitions(key))
    assert [(issue.code, issue.message) for issue in issues] == [
        (
            "invalid_setting_key",
            f'{obj} has invalid settings key "{key}". A settings key must be a plain setting name.',
        )
        for obj in ("table:d.t", "materialized_view:d.mv", "dictionary:d.dict")
    ]


@pytest.mark.parametrize("key", INVALID_KEYS)
def test_rejects_reset_setting_key_from_previous_snapshot(key: str) -> None:
    with pytest.raises(ChxValidationError) as error:
        plan_diff([EVENTS.model_copy(update={"settings": {key: 0}})], [EVENTS])
    assert error.value.issues[0].code == "invalid_setting_key"


def test_accepts_plain_setting_names_on_each_object() -> None:
    assert validate_definitions(definitions("_Setting2")) == []
    assert validate_definitions(definitions("flatten_nested")) == []
