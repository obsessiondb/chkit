"""Port of ``packages/cli/src/test/clause-keyword-columns.e2e.test.ts`` (#918)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from chkit.cli.main import app
from chkit.clickhouse.client import ClickHouseClient
from chkit.core.model import ChxResolvedClickHouseConfig
from tests.e2e_testkit import (
    LOCAL_STACK_ENV,
    create_journal_table_name,
    create_prefix,
    format_test_diagnostic,
)


def _with_literal(text: str) -> dict[str, str]:
    """The two spaces tell the expired rows apart, and the keys of different rows."""
    return {
        "expiry": "ORDER BY tags[1] TTL d + INTERVAL 1 DAY "
        f"DELETE WHERE settings = 1 AND comment = '{text}'",
        "keyed": f"ORDER BY cityHash64(settings, '{text}', comment)",
        "routed": f"PARTITION BY cityHash64(settings, '{text}', comment) ORDER BY ttl",
    }


def _project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, journal: str) -> ClickHouseClient:
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("CHKIT_JOURNAL_TABLE", journal)
    clickhouse = {
        "url": LOCAL_STACK_ENV.clickhouse_url,
        "username": LOCAL_STACK_ENV.clickhouse_user,
        "password": LOCAL_STACK_ENV.clickhouse_password,
        "database": "default",
    }
    (tmp_path / "clickhouse.config.py").write_text(
        "from chkit import define_config\n"
        f"config = define_config({{'schema': './schema.py', 'clickhouse': {clickhouse!r}}})\n"
    )

    return ClickHouseClient.connect(
        ChxResolvedClickHouseConfig.model_validate({**clickhouse, "secure": False})
    )


def chkit(*args: str, code: int = 0) -> Any:
    result = CliRunner().invoke(app, [*args, "--json"])
    assert result.exit_code == code, format_test_diagnostic(" ".join(args), result)
    return json.loads(result.stdout)


def _files(tmp_path: Path) -> dict[Path, bytes]:
    return {
        path: path.read_bytes()
        for path in tmp_path.rglob("*")
        if path.is_file() and "__pycache__" not in path.parts
    }


def test_tables_with_columns_named_after_clauses_survive_pull_replay_and_drift(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = create_prefix("clause_names_py")
    journal = create_journal_table_name("clause_names_py")

    def pull() -> None:
        chkit("pull", "--database", database, "--out-file", "schema.py", "--force")

    with _project(tmp_path, monkeypatch, journal) as db:

        def create(name: str, options: str) -> None:
            db.execute(
                f"CREATE TABLE {database}.{name} (settings UInt8, ttl UInt8, `and` UInt8, "
                f"comment String, tags Array(UInt8), d Date) ENGINE = MergeTree {options}"
            )

        def stored() -> Any:
            return db.query(
                "SELECT name, partition_key, sorting_key, "
                "extract(create_table_query, ' TTL d.*') AS ttl "
                f"FROM system.tables WHERE database = '{database}' ORDER BY name"
            ).rows

        try:
            db.execute(f"CREATE DATABASE {database}")
            create("issue", "ORDER BY settings SETTINGS index_granularity = 1024")
            create(
                "partitioned",
                "PARTITION BY ttl ORDER BY `and` TTL d + INTERVAL 1 DAY "
                "SETTINGS index_granularity = 1024",
            )
            for name, options in _with_literal("TTL ;  SETTINGS b = 1").items():
                create(name, options)
            original = stored()

            pull()
            chkit("generate")
            assert chkit("drift")["drifted"] is False

            db.execute(f"DROP DATABASE {database} SYNC")
            chkit("migrate", "--apply")
            replayed = stored()
            for row, source in zip(replayed, original, strict=True):
                # ClickHouse 26.12 keeps the parentheses chkit writes around a key.
                if row["sorting_key"] == f"({source['sorting_key']})":
                    row["sorting_key"] = source["sorting_key"]
            assert replayed == original
            assert chkit("check", "--strict")["drifted"] is False
            pull()
            assert chkit("generate", "--dryrun")["operationCount"] == 0

            db.execute(
                f"INSERT INTO {database}.expiry (settings, ttl, comment, d) VALUES "
                "(1, 1, 'TTL ;  SETTINGS b = 1', '2020-01-01'), "
                "(1, 2, 'TTL ; SETTINGS b = 1', '2020-01-01'), "
                "(2, 3, 'TTL ;  SETTINGS b = 1', '2020-01-01'), "
                "(1, 4, 'TTL ;  SETTINGS b = 1', today())"
            )
            db.execute(
                f"ALTER TABLE {database}.expiry MATERIALIZE TTL SETTINGS mutations_sync = 2"
            )
            kept = db.query(f"SELECT ttl FROM {database}.expiry ORDER BY ttl").rows
            assert [row["ttl"] for row in kept] == [2, 3, 4]

            db.execute(f"DROP TABLE {database}.issue SYNC")
            create("issue", "ORDER BY ttl SETTINGS index_granularity = 1024")
            for name, options in _with_literal("TTL ; SETTINGS b = 1").items():
                db.execute(f"DROP TABLE {database}.{name} SYNC")
                create(name, options)
            db.execute(f"ALTER TABLE {database}.partitioned MODIFY TTL d + INTERVAL 2 DAY")
            drift = chkit("drift")["tableDrift"]
            assert {item["table"].split(".")[1]: item["reasonCodes"] for item in drift} == {
                "issue": ["primary_key_mismatch", "order_by_mismatch"],
                "partitioned": ["ttl_mismatch"],
                "expiry": ["ttl_mismatch"],
                "keyed": ["primary_key_mismatch", "order_by_mismatch"],
                "routed": ["partition_by_mismatch"],
            }
            pull()
            operations = chkit("generate", "--dryrun")["operations"]
            assert sorted((op["type"], op["key"].split(".")[1]) for op in operations) == [
                ("alter_table_modify_ttl", "expiry:ttl"),
                ("alter_table_modify_ttl", "partitioned:ttl"),
                ("create_table", "issue"),
                ("create_table", "keyed"),
                ("create_table", "routed"),
                ("drop_table", "issue"),
                ("drop_table", "keyed"),
                ("drop_table", "routed"),
            ]
        finally:
            db.execute(f"DROP DATABASE IF EXISTS {database} SYNC")
            db.execute(f"DROP TABLE IF EXISTS default.{journal}")


def test_collapsed_ttl_in_an_older_snapshot_stops_before_changing_which_rows_expire(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = create_prefix("legacy_ttl_py")
    journal = create_journal_table_name("legacy_ttl_py")
    schema = tmp_path / "schema.py"

    def write(gap: str) -> None:
        # As ClickHouse prints it, so that a later pull changes only the whitespace.
        ttl = (
            "d + toIntervalDay(1) WHERE (settings = 3) AND "
            f"(label = 'x{gap}SETTINGS z = 1; TTL')"
        )
        schema.write_text(
            "from chkit import schema, table\n"
            f"events = table(database={database!r}, name='events', engine='MergeTree', "
            "order_by=['id'], columns=[{'name': 'id', 'type': 'UInt8'}, "
            "{'name': 'settings', 'type': 'UInt8'}, {'name': 'label', 'type': 'String'}, "
            f"{{'name': 'd', 'type': 'Date'}}], ttl={ttl!r})\n"
            f"raw_cr = table(database={database!r}, name='raw_cr', engine='MergeTree', "
            "order_by=[\"concat(label, 'a\\rb')\", \"concat(label, 'a\\tb')\"], "
            "partition_by=\"concat(label, 'a\\t\\nb')\", "
            "columns=[{'name': 'label', 'type': 'String'}])\n"
            f"spaced = table(database={database!r}, name='spaced', engine='MergeTree', "
            "order_by=['id'], columns=[{'name': 'id', 'type': 'UInt8'}, "
            "{'name': 'label', 'type': 'String'}, {'name': 'd', 'type': 'Date'}], "
            "ttl=\"d + toIntervalDay(1) WHERE label = 'z  b'\")\n"
            "definitions = schema(events, raw_cr, spaced)\n"
        )

    def kept() -> list[int]:
        rows = db.query(f"SELECT id FROM {database}.events ORDER BY id").rows
        return [row["id"] for row in rows]

    with _project(tmp_path, monkeypatch, journal) as db:
        try:
            # What an older version saved and applied for the two-space schema.
            write(" ")
            chkit("generate")
            chkit("migrate", "--apply")
            db.execute(
                f"INSERT INTO {database}.events VALUES "
                "(1, 3, 'x  SETTINGS z = 1; TTL', today() - 10), "
                "(2, 3, 'x  SETTINGS z = 1; TTL', today())"
            )

            keys = db.query(
                f"SELECT sorting_key FROM system.tables WHERE database = '{database}' AND name = 'raw_cr'"
            ).rows
            assert r"'a\rb'" in keys[0]["sorting_key"]

            write("  ")
            before = _files(tmp_path)
            for command in (
                ("generate", "--dryrun"),
                ("generate",),
                ("generate", "--table", "events"),
                ("snapshot", "rebuild"),
            ):
                issues = chkit(*command, code=1)["issues"]
                assert [issue["code"] for issue in issues] == ["ambiguous_ttl_whitespace"]
            assert _files(tmp_path) == before
            assert chkit("migrate", "--apply")["applied"] == []
            assert kept() == [1, 2]

            write(r"\x20\x20")
            operations = chkit("generate", "--dryrun")["operations"]
            assert [op["type"] for op in operations] == ["alter_table_modify_ttl"]
            chkit("generate")
            chkit("migrate", "--apply")
            db.execute(
                f"ALTER TABLE {database}.events MATERIALIZE TTL SETTINGS mutations_sync = 2"
            )
            assert kept() == [2]
            assert chkit("check", "--strict")["drifted"] is False

            chkit("pull", "--database", database, "--out-file", "schema.py", "--force")
            assert chkit("generate", "--dryrun")["operationCount"] == 0
            assert chkit("drift")["drifted"] is False
        finally:
            db.execute(f"DROP DATABASE IF EXISTS {database} SYNC")
            db.execute(f"DROP TABLE IF EXISTS default.{journal}")
