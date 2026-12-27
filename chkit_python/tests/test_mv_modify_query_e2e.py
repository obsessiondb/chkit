"""A materialized view's query change, end to end (#760).

Port of ``packages/cli/src/test/mv-modify-query.obsessiondb.e2e.test.ts``: the same cases, through the CLI.
"""

from __future__ import annotations

import json
import os
import threading
import time
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path
from typing import Any

import clickhouse_connect  # type: ignore[import-untyped]
import pytest
from typer.testing import CliRunner

from chkit.cli.main import app
from chkit.clickhouse.client import ClickHouseClient
from chkit.clickhouse.ddl_propagation import wait_for_ddl_propagation
from chkit.core.model import ChxResolvedClickHouseConfig
from tests.e2e_testkit import (
    create_journal_table_name,
    create_prefix,
    drop_database,
    format_test_diagnostic,
    live_env_to_client_kwargs,
    poll_until,
    quote_ident,
    resolve_live_env,
    run_once_visible,
)

_ID = {"name": "id", "type": "UInt64"}
_KIND = {"name": "kind", "type": "String"}
_TS = {"name": "ts", "type": "DateTime"}
_COUNTS: dict[str, Any] = {
    "name": "counts",
    "engine": "SummingMergeTree()",
    "columns": [_KIND, {"name": "events", "type": "UInt64"}],
    "order_by": ["kind"],
}


class _Project:
    """A chkit project whose ``events`` table one materialized view reads."""

    def __init__(self, root: Path, database: str, client: Any) -> None:
        self.runner = CliRunner()
        self.root = root
        self.database = database
        self.client = client

    def invoke(self, args: list[str]) -> Any:
        return self.runner.invoke(app, args)

    def run(self, *args: str, code: int = 0) -> Any:
        result = self.invoke([*args, "--json"])
        assert result.exit_code == code, format_test_diagnostic(" ".join(args), result)
        return json.loads(result.stdout)

    def write(self, *definitions: tuple[str, dict[str, Any]]) -> None:
        calls = ", ".join(f"{factory}(**{fields!r})" for factory, fields in definitions)
        (self.root / "schema.py").write_text(
            "from chkit import dictionary, materialized_view, schema, table\n\n"
            f"definitions = schema({calls})\n",
            encoding="utf-8",
        )

    def write_view(
        self, columns: list[dict[str, Any]], query: str, target: dict[str, Any] = _COUNTS
    ) -> None:
        name = target["name"]
        tables = [
            {"name": "events", "engine": "MergeTree()", "columns": columns, "order_by": ["ts"]},
            target,
        ]
        view = {
            "database": self.database,
            "name": f"{name}_mv",
            "to": {"database": self.database, "name": name},
            "as_": query,
        }
        self.write(
            *(("table", {"database": self.database, **fields}) for fields in tables),
            ("materialized_view", view),
        )

    def migrate(self, name: str, *flags: str) -> None:
        self.run("generate", "--name", name)
        self.apply(*flags)

    def apply(self, *flags: str) -> None:
        migrate = self.invoke(["migrate", "--apply", *flags, "--json"])
        for _ in range(4):
            if migrate.exit_code == 0:
                break
            time.sleep(2)
            migrate = self.invoke(["migrate", "--apply", *flags, "--json"])
        assert migrate.exit_code == 0, format_test_diagnostic("migrate", migrate)

    def plan(self, *flags: str) -> list[dict[str, str]]:
        operations: list[dict[str, str]] = self.run("generate", *flags, "--dryrun")["operations"]
        return operations

    def plan_types(self) -> list[str]:
        return [op["type"] for op in self.plan()]

    def plan_views(self, *flags: str) -> set[str]:
        prefix = "materialized_view:app."
        return {
            f"{op['type']} {op['key'].removeprefix(prefix)}"
            for op in self.plan(*flags)
            if op["key"].startswith(prefix)
        }

    def assert_no_drift(self) -> None:
        drift = self.run("drift")
        assert (drift["drifted"], drift["objectDrift"], drift["tableDrift"]) == (False, [], [])

    def insert_kinds(self, *kinds: str) -> None:
        self.insert([f"(now(), '{kind}')" for kind in kinds])

    def insert(self, rows: list[str], using: Any = None) -> None:
        # Replicated and Shared tables drop an insert whose block repeats an earlier
        # one (two clicks in the same second), so every insert is counted on its own.
        (using or self.client).command(
            f"INSERT INTO {quote_ident(self.database)}.events VALUES {', '.join(rows)}",
            settings={"async_insert": 0, "insert_deduplicate": 0},
        )

    def assert_counts(self, expected: dict[str, int]) -> None:
        def counts() -> dict[str, int]:
            rows = self.client.query(
                f"SELECT kind, sum(events) FROM {quote_ident(self.database)}.counts GROUP BY kind"
                " SETTINGS select_sequential_consistency = 1"
            ).result_rows
            return {str(kind): int(events) for kind, events in rows}

        assert poll_until(counts, lambda found: found == expected) == expected


@pytest.fixture
def project(
    ch_client: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, request: pytest.FixtureRequest
) -> Iterator[_Project]:
    env = resolve_live_env()
    label = request.node.name.removeprefix("test_")[:12]
    database = f"{create_prefix(f'mvq_py_{label}')}db"
    journal_table = create_journal_table_name("mvq_py")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("CHKIT_JOURNAL_TABLE", journal_table)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))
    monkeypatch.setenv("CI", "1")
    clickhouse = json.dumps(
        {
            "url": env.clickhouse_url,
            "username": env.clickhouse_user,
            "password": env.clickhouse_password,
            "database": env.clickhouse_database,
        }
    )
    (tmp_path / "clickhouse.config.py").write_text(
        "from chkit import define_config\n\n"
        "config = define_config({\n"
        '    "schema": "./schema.py",\n'
        '    "outDir": "./chkit",\n'
        '    "migrationsDir": "./chkit/migrations",\n'
        '    "metaDir": "./chkit/meta",\n'
        f'    "clickhouse": {clickhouse},\n'
        "})\n"
    )
    client = ch_client._client
    try:
        yield _Project(tmp_path, database, client)
    finally:
        drop_database(client, database)
        client.command(
            f"DROP TABLE IF EXISTS {quote_ident(env.clickhouse_database)}."
            f"{quote_ident(journal_table)} SYNC"
        )


@pytest.mark.obsessiondb
def test_query_only_change_delivers_every_row_once_while_migrate_runs_and_after_lost_journal(  # noqa: PLR0915
    project: _Project,
) -> None:
    database, client = project.database, project.client
    row_columns = [{"name": "id", "type": "UUID"}, _KIND]
    delivered = {
        "name": "delivered",
        "engine": "MergeTree()",
        "columns": row_columns,
        "order_by": ["id"],
    }
    expected: list[tuple[str, str]] = []

    def insert(kind: str, *, reaches: bool = True, using: Any = None) -> None:
        # One new row and one duplicate pair.
        single, twice = str(uuid.uuid4()), str(uuid.uuid4())
        rows = [single, twice, twice]
        project.insert([f"(now(), '{row}', '{kind}')" for row in rows], using)
        if reaches:
            expected.extend((row, kind) for row in rows)

    def assert_delivered() -> None:
        def rows() -> list[tuple[str, str]]:
            found = client.query(
                f"SELECT id, kind FROM {quote_ident(database)}.delivered"
                " SETTINGS select_sequential_consistency = 1"
            )
            return sorted((str(row), str(kind)) for row, kind in found.result_rows)

        assert poll_until(rows, lambda found: found == sorted(expected)) == sorted(expected)

    query = f"SELECT id, kind FROM {database}.events"
    project.write_view([_TS, *row_columns], query, delivered)
    project.migrate("init")
    insert("click")
    insert("heart  beat")

    # Only the kind with two spaces is filtered out.
    changed = f"{query} WHERE kind != 'heart  beat'"
    project.write_view([_TS, *row_columns], changed, delivered)
    assert [(op["type"], op["sql"]) for op in project.plan()] == [
        (
            "alter_materialized_view_modify_query",
            f"ALTER TABLE {database}.delivered_mv MODIFY QUERY\n{changed};",
        )
    ]
    project.run("generate", "--name", "filter")

    finished = threading.Event()
    before = len(expected)

    def insert_until_finished() -> None:
        writer = clickhouse_connect.get_client(**live_env_to_client_kwargs(resolve_live_env()))
        try:
            while not finished.is_set():
                insert("click", using=writer)
        finally:
            writer.close()

    with ThreadPoolExecutor(max_workers=3) as pool:
        writers = [pool.submit(insert_until_finished) for _ in range(3)]
        try:
            migrate = project.invoke(["migrate", "--apply", "--json"])
        finally:
            finished.set()
        for writer in writers:
            writer.result()
    assert migrate.exit_code == 0, format_test_diagnostic("migrate filter", migrate)
    assert len(expected) > before
    insert("heart beat")
    insert("heart  beat", reaches=False)
    assert_delivered()
    project.assert_no_drift()

    # A retry that no longer knows what ran applies the statement again.
    journal = os.environ["CHKIT_JOURNAL_TABLE"]
    client.command(f"TRUNCATE TABLE {quote_ident(client.database)}.{quote_ident(journal)}")
    project.apply()
    insert("click")
    insert("heart  beat", reaches=False)
    assert_delivered()


@pytest.mark.obsessiondb
def test_query_omitting_database_keeps_session_database_and_local_in_alias_changes_in_place(
    project: _Project,
) -> None:
    database, client = project.database, project.client
    session = client.database
    lookup = f"{database}_lookup"

    def joined(where: str) -> str:
        return (
            f"SELECT settings.kind AS kind, count() AS events FROM {database}.events AS settings, {lookup} AS l "
            f"WHERE settings.kind = l.kind{where} GROUP BY kind"
        )

    def literal(kinds: str) -> str:
        return (
            f"WITH ({kinds}) AS {lookup} SELECT kind, count() AS events FROM {database}.events "
            f"WHERE kind IN {lookup} AND position('s' IN kind) > 0 GROUP BY kind"
        )

    def migrate_and_count(name: str, expected: dict[str, int]) -> None:
        project.migrate(name)
        project.insert_kinds("ours", "theirs")
        project.assert_counts(expected)

    client.command(f"CREATE DATABASE IF NOT EXISTS {quote_ident(database)}")
    try:
        for db, kind in ((session, "ours"), (database, "theirs")):
            table = f"{quote_ident(db)}.{quote_ident(lookup)}"
            create = f"CREATE TABLE {table} (kind String) ENGINE = MergeTree ORDER BY kind"
            run_once_visible(partial(client.command, create))
            insert = f"INSERT INTO {table} VALUES ('{kind}')"
            run_once_visible(partial(client.command, insert))
        project.write_view([_TS, _KIND], joined(""))
        migrate_and_count("init", {"ours": 1})

        project.write_view([_TS, _KIND], joined(" AND settings.kind != ''"))
        assert project.plan_types() == ["drop_materialized_view", "create_materialized_view"]
        migrate_and_count("filter", {"ours": 2})

        project.write_view([_TS, _KIND], literal("'theirs', 'x'"))
        migrate_and_count("literal", {"ours": 2, "theirs": 1})

        project.write_view([_TS, _KIND], literal("'ours', 'x'"))
        assert project.plan_types() == ["alter_materialized_view_modify_query"]
        migrate_and_count("alias", {"ours": 3, "theirs": 1})
    finally:
        client.command(f"DROP TABLE IF EXISTS {quote_ident(session)}.{quote_ident(lookup)} SYNC")


@pytest.mark.obsessiondb
def test_recreates_view_when_query_switches_from_dropped_column_to_added_column(
    project: _Project,
) -> None:
    events = f"{project.database}.events"
    project.write_view(
        [_TS, {"name": "legacy_kind", "type": "String"}],
        f"SELECT legacy_kind AS kind, count() AS events FROM {events} GROUP BY kind",
    )
    project.migrate("init")
    project.insert_kinds("click")

    project.write_view(
        [_TS, {"name": "kind", "type": "LowCardinality(String)"}],
        f"SELECT kind, count() AS events FROM {events} WHERE kind != 'heartbeat' GROUP BY kind",
    )
    assert project.plan_types() == [
        "drop_materialized_view",
        "alter_table_add_column",
        "alter_table_drop_column",
        "create_materialized_view",
    ]
    project.migrate("switch", "--allow-destructive")
    project.insert_kinds("view", "heartbeat")
    project.assert_counts({"click": 1, "view": 1})
    project.assert_no_drift()


def _app_table(name: str, *columns: dict[str, Any], **extra: Any) -> tuple[str, dict[str, Any]]:
    fields = {"name": name, "engine": "MergeTree", "columns": [_ID, *columns], "order_by": ["id"]}
    return "table", {"database": "app", **fields, **extra}


def _app_view(name: str, query: str) -> tuple[str, dict[str, Any]]:
    to = {"database": "app", "name": "sink"}
    return "materialized_view", {"database": "app", "name": name, "to": to, "as_": query}


@pytest.mark.obsessiondb
def test_rename_recreates_view_whose_query_follows_it_and_changes_another_in_place(
    project: _Project,
) -> None:
    def write(name: str, *, hint: bool) -> None:
        def renamed(value: Any) -> dict[str, Any]:
            return {"renamed_from": value} if hint else {}

        lookup = {
            "database": "app",
            "name": f"{name}_dict",
            "attributes": [_ID],
            "primary_key": ["id"],
            "source": "FILE(path '/dev/null' format 'CSV')",
            "layout": "FLAT()",
            "lifetime": "300",
            **renamed({"name": "old_dict"}),
        }
        column = {"name": f"{name}_column", "type": "String", **renamed("old_column")}
        project.write(
            _app_table("events"),
            _app_table("sink"),
            _app_table(f"{name}_table", **renamed({"name": "old_table"})),
            _app_table("wide", column),
            ("dictionary", lookup),
            _app_view("by_table", f"SELECT id FROM app.events WHERE id IN app.{name}_table"),
            _app_view("by_dict", f"SELECT id FROM app.events WHERE dictHas('app.{name}_dict', id)"),
            _app_view("by_column", f"SELECT id FROM app.wide WHERE {name}_column != ''"),
            _app_view("unrelated", f"SELECT id FROM app.events WHERE id > {int(hint)}"),
        )

    write("old", hint=False)
    project.run("generate", "--name", "init")
    write("new", hint=True)
    assert project.plan_views() == {
        "alter_materialized_view_modify_query unrelated:query",
        *(
            f"{action}_materialized_view {view}"
            for action in ("create", "drop")
            for view in ("by_column", "by_dict", "by_table")
        ),
    }


@pytest.mark.parametrize("flags", [(), ("--rename-table", "app.old=app.new")])
def test_ambiguous_ttl_on_a_renamed_table_blocks_only_the_scopes_it_is_in(
    project: _Project, flags: tuple[str, ...]
) -> None:
    def write(name: str, gap: str, *, edited: bool) -> None:
        hint = {"renamed_from": {"name": "old"}} if edited and not flags else {}
        added = [{"name": "extra", "type": "String"}] if edited else []
        project.write(
            _app_table(name, _KIND, ttl=f"toDate(id) WHERE kind = 'x{gap}y'", **hint),
            _app_table("events", _KIND),
            _app_table("sink", _KIND),
            _app_table("other", _KIND, *added),
            _app_view("by_table", f"SELECT id, kind FROM app.{name}"),
            _app_view("plain", f"SELECT id, kind FROM app.events WHERE id > {int(edited)}"),
        )

    def files() -> dict[Path, bytes]:
        return {
            path: path.read_bytes()
            for path in project.root.rglob("*")
            if path.is_file() and path.suffix in (".json", ".sql")
        }

    write("old", " ", edited=False)
    project.run("generate", "--name", "init")
    write("new", "  ", edited=True)
    before = files()
    for scope in ((), ("--table", "app.new")):
        for dryrun in (("--dryrun",), ()):
            issues = project.run("generate", *flags, *scope, *dryrun, code=1)["issues"]
            assert [issue["code"] for issue in issues] == ["ambiguous_ttl_whitespace"]
    assert files() == before

    scoped = project.plan(*flags, "--table", "app.other")
    assert [op["type"] for op in scoped] == ["alter_table_add_column"]

    write("new", " ", edited=True)
    assert project.plan_views(*flags) == {
        "drop_materialized_view by_table",
        "create_materialized_view by_table",
        "alter_materialized_view_modify_query plain:query",
    }

    write("new", "  ", edited=True)
    project.run("generate", *flags, "--table", "app.other", "--name", "other")
    assert project.run("generate", *flags, "--dryrun", code=1)["issues"]


@pytest.mark.obsessiondb
def test_type_change_with_its_default_recreates_the_view_between_the_tables_statements(
    project: _Project,
) -> None:
    events, client = f"{quote_ident(project.database)}.events", project.client
    env = resolve_live_env()
    waiter = ClickHouseClient(
        client,
        ChxResolvedClickHouseConfig(
            url=env.clickhouse_url, username=env.clickhouse_user,
            password=env.clickhouse_password, database=env.clickhouse_database,
            secure=env.clickhouse_url.startswith("https:"),
        ),
    )

    def write(kind: str) -> None:
        client.command(
            f"INSERT INTO {events} (ts, kind, size) VALUES (now(), '{kind}', '21')",
            settings={"async_insert": 0, "insert_deduplicate": 0},
        )

    def write_view(type_: str, expression: str, value: str) -> None:
        total = {"name": "total", "type": "UInt64", "default": {"expression": expression}}
        project.write_view(
            [_TS, _KIND, {"name": "size", "type": type_}, total],
            f"SELECT kind, sum({value}) AS events FROM {project.database}.events GROUP BY kind",
        )

    write_view("String", "length(size)", "total")
    project.migrate("init")
    write("before")

    write_view("UInt64", "size * 2", "size + total")
    plan = project.plan()
    assert [
        op["sql"][op["sql"].index("MODIFY") :]
        if op["type"] == "alter_table_modify_column"
        else op["type"]
        for op in plan
    ] == [
        "drop_materialized_view",
        "MODIFY COLUMN `size` UInt64, "
        "MODIFY COLUMN `total` UInt64 DEFAULT materialize(CAST(`size`, 'UInt64')) * 2;",
        "MODIFY COLUMN `total` UInt64 DEFAULT size * 2;",
        "create_materialized_view",
    ]
    for index, op in enumerate(plan, 1):
        client.command(op["sql"].removesuffix(";"))
        wait_for_ddl_propagation(waiter, op["type"], op["key"], statement=op["sql"])
        write(f"after {index}")
    # The view is missing between its DROP and its CREATE, as in every migration that recreates one.
    project.assert_counts({"before": 2, "after 4": 63})
    totals = {"after 1": 2, "after 2": 42, "after 3": 42, "after 4": 42, "before": 2}
    assert client.query(
        f"SELECT kind, size, total FROM {events} ORDER BY kind SETTINGS select_sequential_consistency = 1"
    ).result_rows == [
        (kind, 21, total) for kind, total in totals.items()
    ]
    project.migrate("type")
    write("migrated")
    project.assert_counts({"before": 2, "after 4": 63, "migrated": 63})
    project.assert_no_drift()


@pytest.mark.obsessiondb
def test_output_its_target_lacks_stops_before_the_view_changes(project: _Project) -> None:
    database, client = project.database, project.client
    counts = f"{quote_ident(database)}.counts"

    def query(outputs: str) -> str:
        return (
            f"SELECT kind, {outputs} FROM {database}.events "
            "WHERE kind != 'heartbeat' GROUP BY kind"
        )

    def pending(name: str) -> Path:
        return next((project.root / "chkit" / "migrations").glob(f"*_{name}.sql"))

    project.write_view(
        [_TS, _KIND], f"SELECT kind, count() AS events FROM {database}.events GROUP BY kind"
    )
    project.migrate("init")
    project.insert_kinds("click", "heartbeat")

    project.write_view([_TS, _KIND], query("count() AS event_count"))
    project.run("generate", "--name", "typo")
    refused = project.invoke(["migrate", "--apply", "--json"])
    assert refused.exit_code == 1, format_test_diagnostic("migrate typo", refused)
    assert (
        f'The new query of {database}.counts_mv outputs "event_count", '
        f"but its target {database}.counts has no such column"
    ) in refused.stderr
    journal = quote_ident(os.environ["CHKIT_JOURNAL_TABLE"])
    assert client.query(
        f"SELECT name FROM {journal} WHERE name LIKE '%typo%' SETTINGS select_sequential_consistency = 1"
    ).result_rows == []
    project.insert_kinds("click", "heartbeat")
    project.assert_counts({"click": 2, "heartbeat": 2})

    typo = pending("typo")
    typo.write_text(typo.read_text().replace("event_count", "events"))
    project.apply()
    project.insert_kinds("click", "heartbeat")
    project.assert_counts({"click": 3, "heartbeat": 2})

    # The view itself does not list a column its target gains, so the check has to read the target.
    wider = {**_COUNTS, "columns": [*_COUNTS["columns"], {"name": "seen", "type": "UInt64"}]}
    project.write_view([_TS, _KIND], query("count() AS events"), wider)
    project.migrate("sync")
    client.command(f"ALTER TABLE {counts} DROP COLUMN seen")
    project.write_view([_TS, _KIND], query("count() AS events, count() AS seen"), wider)
    project.run("generate", "--name", "seen")
    seen = pending("seen")
    seen.write_text(f"ALTER TABLE {counts} ADD COLUMN seen UInt64;\n\n{seen.read_text()}")
    project.apply()
    project.insert_kinds("click")
    project.assert_counts({"click": 4, "heartbeat": 2})
    assert client.query(
        f"SELECT sum(seen) FROM {counts} SETTINGS select_sequential_consistency = 1"
    ).result_rows == [(1,)]
    project.assert_no_drift()
