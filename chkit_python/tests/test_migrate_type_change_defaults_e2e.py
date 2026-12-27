"""Port of ``migrate-type-change-defaults.obsessiondb.e2e.test.ts`` (#927).

ClickHouse rejects a type change while an expression needs the old type, and an
expression that needs a type the column doesn't have yet, with code 43.
"""

from __future__ import annotations

from typing import Any

import pytest

from chkit import materialized_view
from chkit.clickhouse.client import ClickHouseClient
from chkit.clickhouse.ddl_propagation import wait_for_ddl_propagation
from chkit.core.model import ChxResolvedClickHouseConfig, SchemaDefinition
from chkit.core.planner import plan_diff
from chkit.core.sql import to_create_sql
from tests.e2e_testkit import create_prefix, poll_until, quote_ident, resolve_live_env
from tests.type_change_cases import FIXTURE, cases, definition

# Local only: chkit runs the same cases, with the same SQL, on ObsessionDB.

_LIVE = [case for case in cases() if "rows" in case]


def _migrate_while_writing(
    change: dict[str, Any], *, extra: dict[str, Any] | None = None, view: str | None = None
) -> list[str]:
    """Apply the plan to a table with a row, each statement twice unless it is a REMOVE.

    After each, write a row that sets only the first column and read every
    column. Return the distinct rows, or with a ``view`` what that materialized
    view of the table wrote.
    """
    env = resolve_live_env()
    db = env.clickhouse_database
    client = ClickHouseClient.connect(
        ChxResolvedClickHouseConfig(
            url=env.clickhouse_url, username=env.clickhouse_user,
            password=env.clickhouse_password, database=db,
            secure=env.clickhouse_url.startswith("https:"),
        )
    )
    name = f"{create_prefix('typechange')}t"
    target, mv, output = (f"{quote_ident(db)}.{quote_ident(name + end)}" for end in ("", "_mv", "_out"))
    old, new = (
        definition(change[side], database=db, name=name, **(extra or {}))
        for side in ("before", "after")
    )
    views: list[SchemaDefinition] = []
    if view is not None:
        views = [materialized_view(
            database=db, name=f"{name}_mv", to={"database": db, "name": f"{name}_out"},
            as_=view.replace("TABLE", target),
        )]
    first, *others = new.columns[1:]
    # An EPHEMERAL column can't be read.
    values = ", ".join(
        f"ifNull(toString({quote_ident(column.name)}), 'NULL')"
        for column in others
        if column.default_kind != "EPHEMERAL"
    )
    result = f"SELECT arrayStringConcat([{values}], ',') AS row FROM {target} ORDER BY id"
    if view is not None:
        result = f"SELECT toString(k) AS row FROM {output} ORDER BY id"
    # Each read below may land on the server that did not take the write.
    result += " SETTINGS select_sequential_consistency = 1"
    every_column = (
        f"SELECT * FROM {target if view is None else output} "
        "SETTINGS asterisk_include_alias_columns = 1, asterisk_include_materialized_columns = 1, "
        "select_sequential_consistency = 1"
    )
    written = 0

    def write_and_read() -> None:
        nonlocal written
        value = change.get("value", "'42'")
        client.execute(f"INSERT INTO {target} (id, {quote_ident(first.name)}) VALUES ({written}, {value})")
        written += 1
        poll_until(lambda: client.query(every_column).rows, lambda found: len(found) >= written)

    try:
        client.execute(to_create_sql(old))
        wait_for_ddl_propagation(client, "create_table", f"table:{db}.{name}")
        for item in views:
            client.execute(f"CREATE TABLE {output} (id UInt64, k UInt64) ENGINE = MergeTree ORDER BY id")
            wait_for_ddl_propagation(client, "create_table", f"table:{db}.{name}_out")
            client.execute(to_create_sql(item))
            wait_for_ddl_propagation(
                client, "create_materialized_view", f"materialized_view:{db}.{name}_mv"
            )
        write_and_read()
        for op in plan_diff([old, *views], [new, *views]).operations:
            for _ in range(1 if " REMOVE " in op.sql else 2):
                client.execute(op.sql)
                wait_for_ddl_propagation(client, op.type, op.key, statement=op.sql)
                write_and_read()
        return list(dict.fromkeys(str(row["row"]) for row in client.query(result).rows))
    finally:
        client.execute(f"DROP VIEW IF EXISTS {mv}")
        client.execute(f"DROP TABLE IF EXISTS {output}")
        client.execute(f"DROP TABLE IF EXISTS {target}")
        client.close()


@pytest.mark.parametrize("change", _LIVE, ids=lambda change: change["label"])
def test_every_statement_repeats_and_every_write_and_read_works(change: dict[str, Any]) -> None:
    rows = change["rows"]
    if change["kind"] == "ALIAS":
        rows = change.get("aliasRows", rows)
    assert _migrate_while_writing(change) == rows


@pytest.mark.parametrize("reader", FIXTURE["readers"], ids=lambda reader: reader["label"])
def test_an_expression_outside_the_columns_accepts_every_write(reader: dict[str, Any]) -> None:
    change = next(case for case in _LIVE if case["label"] == "columns read by a third expression")
    view = reader.get("view")
    rows = _migrate_while_writing(change, extra=reader.get("table"), view=view)
    assert rows == (change["rows"] if view is None else ["100", "33"])
