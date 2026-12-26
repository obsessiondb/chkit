"""The check before MODIFY QUERY (TS ``view-outputs.test.ts``)."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from chkit.clickhouse.view_outputs import assert_view_outputs_in_target

_TARGET = "CREATE MATERIALIZED VIEW app.mv TO app.out (`id` UInt64) AS SELECT id FROM app.src"


class _Server:
    """The reads of a view app.mv whose target has the column id."""

    def __init__(self, outputs: list[str], ddl: str | None = _TARGET) -> None:
        self.outputs, self.ddl = outputs, ddl
        self.described: list[str] = []

    def query(self, sql: str, _settings: Any = None) -> Any:
        if not sql.startswith("DESCRIBE TABLE "):
            rows = [] if self.ddl is None else [{"database": "app", "ddl": self.ddl}]
            return SimpleNamespace(rows=rows)
        self.described.append(sql.removeprefix("DESCRIBE TABLE "))
        columns = {"id": "", "day": "MATERIALIZED", "label": "ALIAS"}
        if len(self.described) == 2:
            columns = dict.fromkeys(self.outputs, "")
        return SimpleNamespace(
            rows=[{"name": name, "default_type": kind} for name, kind in columns.items()]
        )


def _check(server: Any, query: str) -> None:
    assert_view_outputs_in_target(server, f"ALTER TABLE app.mv MODIFY QUERY\n{query};")


def test_compares_only_the_query_of_the_statement_with_the_target() -> None:
    server = _Server(["id"])
    query = "SELECT id FROM app.src WHERE s = ' MODIFY QUERY ;'"
    _check(server, query)
    assert server.described == ["app.out", f"view(SELECT * FROM (\n{query}\n))"]


@pytest.mark.parametrize("name", ["ID", "day", "label"])
def test_refuses_an_output_the_target_cannot_store(name: str) -> None:
    with pytest.raises(ValueError, match=rf'app.mv outputs "{name}", but its target app.out has no'):
        _check(_Server([name]), "SELECT 1")


@pytest.mark.parametrize("ddl", [None, ""])
def test_refuses_a_view_whose_statement_this_user_cannot_see(ddl: str | None) -> None:
    with pytest.raises(ValueError, match=r"lacks the grant SHOW COLUMNS ON app.mv"):
        _check(_Server([], ddl), "SELECT 1")


def test_skips_a_view_that_stores_its_own_rows() -> None:
    server = _Server(["x"], "CREATE MATERIALIZED VIEW app.mv (`x` UInt8) ENGINE = Memory AS SELECT 1")
    _check(server, "SELECT 1 AS x")
    assert server.described == []
