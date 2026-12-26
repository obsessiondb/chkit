"""Check a materialized view's new query against its target (TS ``view-outputs.ts``)."""

from __future__ import annotations

import json
from typing import Any

from chkit.clickhouse.client import ClickHouseClient
from chkit.clickhouse.ddl_propagation import _quote
from chkit.clickhouse.introspect import parse_materialized_view_target
from chkit.core.identifier import render_qualified_name
from chkit.core.sql_lexer import identifier_name, is_trivia, tokenize_sql


def assert_view_outputs_in_target(
    client: ClickHouseClient, sql: str, settings: dict[str, Any] | None = None
) -> None:
    """Stop a MODIFY QUERY whose query outputs a column the view's target lacks.

    ClickHouse accepts it, then drops that column's values on every insert.
    """
    tokens = [token for token in tokenize_sql(sql) if not is_trivia(token)]
    words = [token.text.upper() for token in tokens]
    modify = next((i for i in range(len(words)) if words[i : i + 2] == ["MODIFY", "QUERY"]), None)
    if modify is None:
        return
    label = view = identifier_name(tokens[2]) or ""
    in_database = "currentDatabase()"
    if words[3] == ".":
        in_database, view = f"'{_quote(view)}'", identifier_name(tokens[4]) or ""
        label = render_qualified_name(label, view)
    rows = client.query(
        "SELECT database, create_table_query AS ddl FROM system.tables "
        f"WHERE database = {in_database} AND name = '{_quote(view)}'",
        settings,
    ).rows
    # Without SHOW COLUMNS on the view, ClickHouse 26.12 lists it with an empty statement.
    if not rows or not rows[0]["ddl"]:
        raise ValueError(
            f"Cannot check the new query of {label}: the view doesn't exist, or this user lacks "
            f"the grant SHOW COLUMNS ON {label}."
        )
    to = parse_materialized_view_target(rows[0]["ddl"], rows[0]["database"])
    if to is None:
        return

    def describe(source: str) -> list[str]:
        columns = client.query(f"DESCRIBE TABLE {source}", settings).rows
        # A view can't write ALIAS and MATERIALIZED columns.
        return [c["name"] for c in columns if c["default_type"] not in ("ALIAS", "MATERIALIZED")]

    target = render_qualified_name(*to)
    columns = describe(target)
    end = tokens[-1].start if words[-1] == ";" else None
    # Describing the bare query would run its scalar subqueries, which can scan the whole source.
    outputs = describe(f"view(SELECT * FROM ({sql[tokens[modify + 1].end : end]}\n))")
    missing = [column for column in outputs if column not in columns]
    if missing:
        listed = ", ".join(json.dumps(column, ensure_ascii=False) for column in missing)
        raise ValueError(
            f"The new query of {label} outputs {listed}, but its target {target} has no such "
            "column to write to, so ClickHouse would silently drop the values. The view was not "
            "changed. Fix the name with AS, remove the output, or add the column to the target "
            "first."
        )
