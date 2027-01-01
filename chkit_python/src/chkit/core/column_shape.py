from __future__ import annotations

import json
from typing import Any

from chkit.core.column_default import (
    literal_default_fingerprint,
    parse_column_default,
    render_default,
)
from chkit.core.model import ColumnDefinition
from chkit.core.sql import column_codec_fingerprint, column_type_fingerprint


def _normalized_column(column: ColumnDefinition) -> dict[str, Any]:
    data = column.model_dump(mode="json", by_alias=False)
    data.pop("name", None)
    data.pop("renamed_from", None)
    data.pop("nullable", None)
    data["type"] = column_type_fingerprint(column)
    if column.default is not None:
        parsed = parse_column_default(column.default)
        sql = parsed.sql if parsed.kind == "expression" else render_default(column.default)
        data["default"] = literal_default_fingerprint(sql) or sql
    data["codec"] = column_codec_fingerprint(column)
    return data


def _column_identity(column: ColumnDefinition) -> str:
    return json.dumps(_normalized_column(column), sort_keys=True, default=str)


def _columns_equal(left: ColumnDefinition, right: ColumnDefinition) -> bool:
    return _column_identity(left) == _column_identity(right)
