"""A materialized view whose query changes (#760): in place, unless that could fail or misread.

``test/fixtures/mv-query-changes.json`` is shared with ``mv-query-changes.test.ts``.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from chkit import dictionary, materialized_view, table, view
from chkit.core.model import SchemaDefinition
from chkit.core.planner import plan_diff

_FIXTURE: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parents[2] / "test/fixtures/mv-query-changes.json").read_text(
        encoding="utf-8"
    )
)
_BEFORE = {"mvs": {"mv": "SELECT id FROM app.src"}}
_AFTER = {"mvs": {"mv": "SELECT id FROM app.src WHERE id > 0"}}


def _definitions(schema: dict[str, Any], shared: dict[str, Any]) -> list[SchemaDefinition]:
    merged = {**shared, **schema}
    tables = {"src": {}, "out": {}, **shared.get("tables", {}), **schema.get("tables", {})}
    definitions: list[SchemaDefinition] = [
        table(
            database="app",
            name=name,
            engine="MergeTree",
            order_by=[merged.get("orderBy", {}).get(name, "id")],
            columns=[
                {"name": column, **({"type": type_} if isinstance(type_, str) else type_)}
                for column, type_ in {"id": "UInt64", **columns}.items()
            ],
        )
        for name, columns in tables.items()
    ]
    definitions += [
        view(database="app", name=name, as_=query) for name, query in merged.get("views", {}).items()
    ]
    if name := merged.get("dictionary"):
        definitions.append(
            dictionary(
                database="app",
                name=name,
                attributes=[{"name": "id", "type": "UInt64"}],
                primary_key=["id"],
                source="HTTP(URL 'http://localhost/rows' FORMAT 'CSV')",
                layout="FLAT()",
                lifetime=merged.get("lifetime", "0"),
            )
        )
    for name, mv in merged["mvs"].items():
        fields: dict[str, Any] = {"as": mv} if isinstance(mv, str) else mv
        definition = materialized_view(
            database="app",
            name=name,
            to={"database": "app", "name": fields.get("to", "out")},
            as_=fields["as"],
            refresh=fields.get("refresh"),
            comment=fields.get("comment"),
        )
        security = fields.get("security")
        definitions.append(definition.model_copy(update={"sql_security": security}))
    return definitions


def _types(old: str, new: str) -> list[str]:
    before, after = (_definitions({"mvs": {"mv": query}}, {}) for query in (old, new))
    return [op.type for op in plan_diff(before, after).operations]


@pytest.mark.parametrize("case", _FIXTURE["plans"], ids=lambda case: case["name"])
def test_plan_when(case: dict[str, Any]) -> None:
    shared = case.get("shared", {})
    operations = plan_diff(
        _definitions({**_BEFORE, **case.get("old", {})}, shared),
        _definitions({**_AFTER, **case.get("new", {})}, shared),
        renamed=case.get("renamed"),
    ).operations
    assert [f"{op.type} {op.key}" for op in operations] == case["plan"]
    for op in operations:
        if op.key.startswith("materialized_view:"):
            assert op.risk == ("safe" if op.key.endswith(":comment") else "caution")


@pytest.mark.parametrize(
    ("reason", "query"),
    [(reason, query) for reason, queries in _FIXTURE["recreated"].items() for query in queries],
)
def test_recreates_the_view(reason: str, query: str) -> None:
    recreated = ["drop_materialized_view", "create_materialized_view"]
    before = _BEFORE["mvs"]["mv"]
    assert (_types(before, query), _types(query, before)) == (recreated, recreated), reason


@pytest.mark.parametrize("query", _FIXTURE["inPlace"])
def test_changes_the_view_in_place(query: str) -> None:
    assert _types(_BEFORE["mvs"]["mv"], query) == ["alter_materialized_view_modify_query"]
