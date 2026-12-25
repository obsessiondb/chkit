"""A materialized view's query change, end to end (#760).

Port of ``packages/cli/src/test/mv-modify-query.e2e.test.ts``: the same cases, through the CLI.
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
from tests.e2e_testkit import (
    create_journal_table_name,
    create_prefix,
    format_test_diagnostic,
    live_env_to_client_kwargs,
    poll_until,
    quote_ident,
    resolve_live_env,
    run_once_visible,
)

_COUNTS: dict[str, Any] = {
    "name": "counts",
    "engine": "SummingMergeTree()",
    "columns": [{"name": "kind", "type": "String"}, {"name": "events", "type": "UInt64"}],
    "order_by": ["kind"],
}


class _Project:
    def __init__(self, root: Path, database: str) -> None:
        self.runner = CliRunner()
        self.root = root
        self.database = database

    def invoke(self, args: list[str]) -> Any:
        return self.runner.invoke(app, args)

    def write_schema(
        self,
        events_columns: list[dict[str, str]],
        view_query: str,
        target: dict[str, Any] | None = None,
    ) -> None:
        database = self.database
        events = {
            "database": database,
            "name": "events",
            "engine": "MergeTree()",
            "columns": events_columns,
            "order_by": ["ts"],
        }
        target = {"database": database, **(target or _COUNTS)}
        view = {
            "database": database,
            "name": f"{target['name']}_mv",
            "to": {"database": database, "name": target["name"]},
            "as_": view_query,
        }
        (self.root / "schema.py").write_text(
            "from chkit import materialized_view, schema, table\n\n"
            f"definitions = schema(table(**{events!r}), table(**{target!r}), "
            f"materialized_view(**{view!r}))\n",
            encoding="utf-8",
        )

    def generate(self, name: str) -> None:
        generate = self.invoke(["generate", "--name", name, "--json"])
        assert generate.exit_code == 0, format_test_diagnostic(f"generate {name}", generate)

    def migrate(self, name: str, flags: list[str]) -> None:
        self.generate(name)
        self.apply(name, flags)

    def apply(self, name: str, flags: list[str]) -> None:
        migrate = self.invoke(["migrate", "--apply", *flags, "--json"])
        for _ in range(4):
            if migrate.exit_code == 0:
                break
            time.sleep(2)
            migrate = self.invoke(["migrate", "--apply", *flags, "--json"])
        assert migrate.exit_code == 0, format_test_diagnostic(f"migrate {name}", migrate)

    def plan(self) -> list[tuple[str, str]]:
        plan = self.invoke(["generate", "--dryrun", "--json"])
        assert plan.exit_code == 0, format_test_diagnostic("generate --dryrun", plan)
        return [(op["type"], op["sql"]) for op in json.loads(plan.stdout)["operations"]]

    def plan_types(self) -> list[str]:
        return [type_ for type_, _ in self.plan()]

    def assert_no_drift(self) -> None:
        drift = self.invoke(["drift", "--json"])
        assert drift.exit_code == 0, format_test_diagnostic("drift", drift)
        payload = json.loads(drift.stdout)
        assert payload["objectDrift"] == []
        assert payload["tableDrift"] == []
        assert payload["drifted"] is False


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
    try:
        yield _Project(tmp_path, database)
    finally:
        client = ch_client._client
        client.command(f"DROP DATABASE IF EXISTS {quote_ident(database)} SYNC")
        client.command(
            f"DROP TABLE IF EXISTS {quote_ident(env.clickhouse_database)}."
            f"{quote_ident(journal_table)} SYNC"
        )


def _insert(client: Any, database: str, *kinds: str) -> None:
    # Replicated and Shared tables drop an insert whose block repeats an earlier
    # one (two clicks in the same second), so every insert is counted on its own.
    values = ", ".join(f"(now(), '{kind}')" for kind in kinds)
    client.command(
        f"INSERT INTO {quote_ident(database)}.events VALUES {values}",
        settings={"async_insert": 0, "insert_deduplicate": 0},
    )


def _target_counts(ch_client: Any, database: str) -> dict[str, int]:
    rows = ch_client._client.query(
        f"SELECT kind, sum(events) FROM {quote_ident(database)}.counts GROUP BY kind"
    ).result_rows
    return {str(kind): int(events) for kind, events in rows}


def test_query_only_change_delivers_every_row_once_while_migrate_runs_and_after_lost_journal(  # noqa: PLR0915
    project: _Project, ch_client: Any
) -> None:
    database = project.database
    client = ch_client._client
    row_columns = [{"name": "id", "type": "UUID"}, {"name": "kind", "type": "String"}]
    columns = [{"name": "ts", "type": "DateTime"}, *row_columns]
    delivered = {
        "name": "delivered",
        "engine": "MergeTree()",
        "columns": row_columns,
        "order_by": ["id"],
    }
    expected: list[tuple[str, str]] = []

    def insert(kind: str, *, reaches: bool = True, using: Any = client) -> None:
        # One new row and one duplicate pair. Shared tables drop an insert
        # whose block repeats an earlier one, so that is off.
        single, twice = str(uuid.uuid4()), str(uuid.uuid4())
        rows = [single, twice, twice]
        values = ", ".join(f"(now(), '{row}', '{kind}')" for row in rows)
        using.command(
            f"INSERT INTO {quote_ident(database)}.events VALUES {values}",
            settings={"async_insert": 0, "insert_deduplicate": 0},
        )
        if reaches:
            expected.extend((row, kind) for row in rows)

    def assert_delivered() -> None:
        def rows() -> list[tuple[str, str]]:
            found = client.query(f"SELECT id, kind FROM {quote_ident(database)}.delivered")
            return sorted((str(row), str(kind)) for row, kind in found.result_rows)

        assert poll_until(rows, lambda found: found == sorted(expected)) == sorted(expected)

    query = f"SELECT id, kind FROM {database}.events"
    project.write_schema(columns, query, delivered)
    project.migrate("init", [])
    insert("click")
    insert("heart  beat")

    # Only the kind with two spaces is filtered out.
    changed = f"{query} WHERE kind != 'heart  beat'"
    project.write_schema(columns, changed, delivered)
    assert project.plan() == [
        (
            "alter_materialized_view_modify_query",
            f"ALTER TABLE {database}.delivered_mv MODIFY QUERY\n{changed};",
        )
    ]
    project.generate("filter")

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
    project.apply("again", [])
    insert("click")
    insert("heart  beat", reaches=False)
    assert_delivered()


def test_query_omitting_database_keeps_session_database_and_local_in_alias_changes_in_place(
    project: _Project, ch_client: Any
) -> None:
    database = project.database
    client = ch_client._client
    session = client.database
    lookup = f"{database}_lookup"
    columns = [{"name": "ts", "type": "DateTime"}, {"name": "kind", "type": "String"}]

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

    def insert_and_expect(expected: dict[str, int]) -> None:
        _insert(client, database, "ours", "theirs")
        counted = poll_until(lambda: _target_counts(ch_client, database), lambda c: c == expected)
        assert counted == expected

    client.command(f"CREATE DATABASE IF NOT EXISTS {quote_ident(database)}")
    try:
        for db, kind in ((session, "ours"), (database, "theirs")):
            table = f"{quote_ident(db)}.{quote_ident(lookup)}"
            client.command(f"CREATE TABLE {table} (kind String) ENGINE = MergeTree ORDER BY kind")
            insert = f"INSERT INTO {table} VALUES ('{kind}')"
            run_once_visible(partial(client.command, insert))
        project.write_schema(columns, joined(""))
        project.migrate("init", [])
        insert_and_expect({"ours": 1})

        project.write_schema(columns, joined(" AND settings.kind != ''"))
        assert project.plan_types() == ["drop_materialized_view", "create_materialized_view"]
        project.migrate("filter", [])
        insert_and_expect({"ours": 2})

        project.write_schema(columns, literal("'theirs', 'x'"))
        project.migrate("literal", [])
        insert_and_expect({"ours": 2, "theirs": 1})

        project.write_schema(columns, literal("'ours', 'x'"))
        assert project.plan_types() == ["alter_materialized_view_modify_query"]
        project.migrate("alias", [])
        insert_and_expect({"ours": 3, "theirs": 1})
    finally:
        client.command(f"DROP TABLE IF EXISTS {quote_ident(session)}.{quote_ident(lookup)} SYNC")


def test_recreates_view_when_query_switches_from_dropped_column_to_added_column(
    project: _Project, ch_client: Any
) -> None:
    database = project.database
    project.write_schema(
        [{"name": "ts", "type": "DateTime"}, {"name": "legacy_kind", "type": "String"}],
        f"SELECT legacy_kind AS kind, count() AS events FROM {database}.events GROUP BY kind",
    )
    project.migrate("init", [])
    _insert(ch_client._client, database, "click")

    project.write_schema(
        [{"name": "ts", "type": "DateTime"}, {"name": "kind", "type": "LowCardinality(String)"}],
        f"SELECT kind, count() AS events FROM {database}.events "
        "WHERE kind != 'heartbeat' GROUP BY kind",
    )
    assert project.plan_types() == [
        "drop_materialized_view",
        "alter_table_add_column",
        "alter_table_drop_column",
        "create_materialized_view",
    ]
    project.migrate("switch", ["--allow-destructive"])
    _insert(ch_client._client, database, "view", "heartbeat")

    expected = {"click": 1, "view": 1}
    counted = poll_until(lambda: _target_counts(ch_client, database), lambda c: c == expected)
    assert counted == expected
    project.assert_no_drift()


def test_rename_recreates_view_whose_query_follows_it_and_changes_another_in_place(
    project: _Project,
) -> None:
    def write(name: str, column: str, *, hint: bool) -> None:
        def renamed(value: Any) -> dict[str, Any]:
            return {"renamed_from": value} if hint else {}

        id_column = {"name": "id", "type": "UInt64"}

        def app_table(table: str, *columns: dict[str, Any], **extra: Any) -> str:
            fields = {
                "database": "app",
                "name": table,
                "engine": "MergeTree",
                "columns": [id_column, *columns],
                "order_by": ["id"],
                **extra,
            }
            return f"table(**{fields!r})"

        def view(view_name: str, query: str) -> str:
            fields = {
                "database": "app",
                "name": view_name,
                "to": {"database": "app", "name": "sink"},
                "as_": query,
            }
            return f"materialized_view(**{fields!r})"

        lookup = {
            "database": "app",
            "name": f"{name}_dict",
            "attributes": [id_column],
            "primary_key": ["id"],
            "source": "FILE(path '/dev/null' format 'CSV')",
            "layout": "FLAT()",
            "lifetime": "300",
            **renamed({"name": "old_dict"}),
        }
        definitions = [
            app_table("events"),
            app_table("sink"),
            app_table(f"{name}_table", **renamed({"name": "old_table"})),
            app_table("wide", {"name": column, "type": "String", **renamed("old_column")}),
            f"dictionary(**{lookup!r})",
            view("by_table", f"SELECT id FROM app.events WHERE id IN app.{name}_table"),
            view("by_dict", f"SELECT id FROM app.events WHERE dictHas('app.{name}_dict', id)"),
            view("by_column", f"SELECT id FROM app.wide WHERE {column} != ''"),
            view("unrelated", f"SELECT id FROM app.events WHERE id > {int(hint)}"),
        ]
        (project.root / "schema.py").write_text(
            "from chkit import dictionary, materialized_view, schema, table\n\n"
            f"definitions = schema({', '.join(definitions)})\n",
            encoding="utf-8",
        )

    write("old", "old_column", hint=False)
    project.generate("init")
    write("new", "new_column", hint=True)
    plan = project.invoke(["generate", "--dryrun", "--json"])
    assert plan.exit_code == 0, format_test_diagnostic("generate --dryrun", plan)
    operations = json.loads(plan.stdout)["operations"]
    prefix = "materialized_view:app."
    views = sorted(
        f"{op['type']} {op['key'].removeprefix(prefix)}"
        for op in operations
        if op["key"].startswith(prefix)
    )
    assert views == [
        "alter_materialized_view_modify_query unrelated:query",
        "create_materialized_view by_column",
        "create_materialized_view by_dict",
        "create_materialized_view by_table",
        "drop_materialized_view by_column",
        "drop_materialized_view by_dict",
        "drop_materialized_view by_table",
    ]


@pytest.mark.parametrize("flags", [(), ("--rename-table", "app.old=app.new")])
def test_ambiguous_ttl_on_a_renamed_table_blocks_only_the_scopes_it_is_in(
    project: _Project, flags: tuple[str, ...]
) -> None:
    def write(name: str, gap: str, *, edited: bool) -> None:
        columns = [{"name": "id", "type": "UInt64"}, {"name": "kind", "type": "String"}]
        added = [{"name": "extra", "type": "String"}] if edited else []
        base = {"database": "app", "engine": "MergeTree", "order_by": ["id"], "columns": columns}
        hint = {"renamed_from": {"name": "old"}} if edited and not flags else {}
        tables = [
            {**base, "name": name, "ttl": f"toDate(id) WHERE kind = 'x{gap}y'", **hint},
            {**base, "name": "events"},
            {**base, "name": "sink"},
            {**base, "name": "other", "columns": [*columns, *added]},
        ]
        to = {"database": "app", "name": "sink"}
        views = [
            {"name": "by_table", "as_": f"SELECT id, kind FROM app.{name}"},
            {"name": "plain", "as_": f"SELECT id, kind FROM app.events WHERE id > {int(edited)}"},
        ]
        definitions = [f"table(**{fields!r})" for fields in tables]
        definitions += [
            f"materialized_view(**{ {'database': 'app', 'to': to, **fields}!r})" for fields in views
        ]
        (project.root / "schema.py").write_text(
            "from chkit import materialized_view, schema, table\n\n"
            f"definitions = schema({', '.join(definitions)})\n",
            encoding="utf-8",
        )

    def files() -> dict[Path, bytes]:
        return {
            path: path.read_bytes()
            for path in project.root.rglob("*")
            if path.is_file() and path.suffix in (".json", ".sql")
        }

    def plan(*args: str, code: int = 0) -> Any:
        result = project.invoke(["generate", *args, "--json"])
        assert result.exit_code == code, format_test_diagnostic(f"generate {args}", result)
        return json.loads(result.stdout)

    write("old", " ", edited=False)
    project.generate("init")
    write("new", "  ", edited=True)
    before = files()
    for scope in ((), ("--table", "app.new")):
        for dryrun in (("--dryrun",), ()):
            issues = plan(*flags, *scope, *dryrun, code=1)["issues"]
            assert [issue["code"] for issue in issues] == ["ambiguous_ttl_whitespace"]
    assert files() == before

    scoped = plan(*flags, "--table", "app.other", "--dryrun")["operations"]
    assert [op["type"] for op in scoped] == ["alter_table_add_column"]

    write("new", " ", edited=True)
    keys = {(op["type"], op["key"]) for op in plan(*flags, "--dryrun")["operations"]}
    prefix = "materialized_view:app."
    assert {op for op in keys if op[1].startswith(prefix)} == {
        ("drop_materialized_view", f"{prefix}by_table"),
        ("create_materialized_view", f"{prefix}by_table"),
        ("alter_materialized_view_modify_query", f"{prefix}plain:query"),
    }

    write("new", "  ", edited=True)
    plan(*flags, "--table", "app.other", "--name", "other")
    assert plan(*flags, "--dryrun", code=1)["issues"]
