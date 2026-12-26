"""The type changes of ``test/fixtures/type-change-defaults.json``, shared with the TS tests (#927)."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from chkit import SQLExpression, TableDefinition, table

FIXTURE: dict[str, list[dict[str, Any]]] = json.loads(
    (Path(__file__).resolve().parents[2] / "test/fixtures/type-change-defaults.json").read_text(
        encoding="utf-8"
    )
)
_COLUMN = re.compile(
    r"(\S+) (.+?)(?: (DEFAULT|MATERIALIZED|ALIAS|EPHEMERAL)(?: (.+?))?)?(?: CODEC\((\w+)\))?"
)


def _column(ddl: str) -> dict[str, Any]:
    """``x UInt64 DEFAULT a + 1`` as a column."""
    match = _COLUMN.fullmatch(ddl)
    assert match is not None, ddl
    name, type_, kind, expression, codec = match.groups()
    default = None if expression is None else SQLExpression(expression=expression)
    column = {"name": name, "type": type_, "defaultKind": kind, "default": default}
    column["codec"] = None if codec is None else {"kind": codec}
    return {key: value for key, value in column.items() if value is not None}


def definition(
    columns: list[str], *, database: str = "app", name: str = "t", **extra: Any
) -> TableDefinition:
    return table(**{
        "database": database, "name": name, "engine": "MergeTree()",
        "primaryKey": ["id"], "orderBy": ["id"],
        "columns": [_column(ddl) for ddl in ["id UInt64", *columns]], **extra,
    })


def cases() -> list[dict[str, Any]]:
    """Every case once for each of its ``kinds``, which replace ``KIND``."""
    expanded: list[dict[str, Any]] = []
    for case in FIXTURE["cases"]:
        for kind in case.get("kinds", [""]):
            filled = {
                key: [line.replace("KIND", kind) for line in case[key]]
                for key in ("before", "after", "plan")
            }
            label = f"{case['label']} {kind}".strip()
            expanded.append({**case, **filled, "label": label, "kind": kind})
    return expanded
