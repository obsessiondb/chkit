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


def test_tables_with_columns_named_after_clauses_survive_pull_replay_and_drift(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = create_prefix("clause_names_py")
    journal = create_journal_table_name("clause_names_py")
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

    def chkit(*args: str) -> Any:
        result = CliRunner().invoke(app, [*args, "--json"])
        assert result.exit_code == 0, format_test_diagnostic(" ".join(args), result)
        return json.loads(result.stdout)

    def pull() -> None:
        chkit("pull", "--database", database, "--out-file", "schema.py", "--force")

    with ClickHouseClient.connect(ChxResolvedClickHouseConfig.model_validate({**clickhouse, "secure": False})) as db:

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
            )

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
            assert stored() == original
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
