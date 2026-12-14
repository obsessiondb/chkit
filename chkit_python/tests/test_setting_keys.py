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
    "a..b",
    ".a",
    "a.",
    "`a` /* comment */",
    "`a b`",
    "`a`.`b`",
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


def definitions(key: str, **extra: int) -> list[SchemaDefinition]:
    settings: dict[str, str | int | float] = {key: 0, **extra}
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


@pytest.mark.parametrize(
    "key",
    ["`merge_with_ttl_timeout`", '"merge_with_ttl_timeout"', "“merge_with_ttl_timeout”",
     r"`\x6derge_with_ttl_timeout`"],
)
def test_normalizes_quoted_keys_on_every_object(key: str) -> None:
    plain = definitions("merge_with_ttl_timeout")
    assert plan_diff(definitions(key), plain).operations == []
    assert plan_diff(plain, definitions(key)).operations == []


def test_modifies_quoted_snapshot_setting_by_plain_name() -> None:
    old = EVENTS.model_copy(update={"settings": {"`merge_with_ttl_timeout`": 0}})
    new = EVENTS.model_copy(update={"settings": {"merge_with_ttl_timeout": 60}})
    assert [op.sql for op in plan_diff([old], [new]).operations] == [
        "ALTER TABLE d.t MODIFY SETTING merge_with_ttl_timeout = 60;"
    ]


def test_accepts_dotted_settings_on_every_object() -> None:
    assert validate_definitions(definitions("custom_example.region")) == []


def test_reports_both_conflicting_spellings() -> None:
    defs = definitions("`region`", region=1)
    assert [issue.message for issue in validate_definitions(defs)] == [
        f'{obj} has conflicting settings keys "`region`" and "region".'
        for obj in ("table:d.t", "materialized_view:d.mv", "dictionary:d.dict")
    ]
    with pytest.raises(ChxValidationError):
        plan_diff([], defs)


def test_points_to_snapshot_for_unrecoverable_reset_key() -> None:
    old = EVENTS.model_copy(update={"settings": {"bad key": 1}})
    with pytest.raises(ChxValidationError) as error:
        plan_diff([old], [EVENTS])
    message = error.value.issues[0].message
    assert "snapshot" in message
    assert "bad key" in message
    assert "Fix" in message
    assert "snapshot.json" in message


def test_collision_does_not_create_a_conflict_with_default_granularity() -> None:
    settings = {"`index_granularity`": 4096, "`region`": 1, "region": 2}
    with pytest.raises(ChxValidationError) as error:
        plan_diff([], [EVENTS.model_copy(update={"settings": settings})])
    assert [issue.message for issue in error.value.issues] == [
        'table:d.t has conflicting settings keys "`region`" and "region".'
    ]
