"""Port of ``packages/cli/test/cluster-server-local-tables.e2e.test.ts``.

ObsessionDB keeps a Memory table on the server that created it. Here a table in
the Atomic database exists on one of two servers, and the journal is in a
Replicated database, on both; chkit finds them through the ``default`` cluster.

Run explicitly after ``bun run cluster:up`` (``test/cluster``) with
``pytest tests_cluster``. Hard-fails (never skips) if a server is unreachable.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import clickhouse_connect  # type: ignore[import-untyped]
import pytest
from tests.e2e_testkit import create_journal_table_name, create_prefix, format_test_diagnostic
from typer.testing import CliRunner

from chkit.cli.main import app

PORTS = (8123, 8124)
USER = os.environ.get("CLICKHOUSE_USER") or "default"
PASSWORD = os.environ.get("CLICKHOUSE_PASSWORD") or "clusterpass"


def test_migrate_creates_changes_and_drops_a_memory_table_that_one_server_holds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    prefix = create_prefix("serverlocal_py")
    local, replicated = f"{prefix}local", f"{prefix}replicated"
    nodes = [
        clickhouse_connect.get_client(host="localhost", port=port, username=USER, password=PASSWORD)
        for port in PORTS
    ]
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("CHKIT_JOURNAL_TABLE", create_journal_table_name("serverlocal_py"))
    monkeypatch.setenv("CI", "1")
    config = {
        "schema": "./schema.py",
        "outDir": ".",
        "migrationsDir": "./migrations",
        "metaDir": "./meta",
        "clickhouse": {
            "url": f"http://localhost:{PORTS[0]}",
            "username": USER,
            "password": PASSWORD,
            "database": replicated,
        },
    }
    (tmp_path / "clickhouse.config.py").write_text(
        f"from chkit import define_config\n\nconfig = define_config({json.dumps(config)})\n"
    )
    (tmp_path / "migrations").mkdir()
    table = f"{local}.m"
    statements = [
        ("create_table", f"table:{table}", f"CREATE TABLE {table} (id UInt64) ENGINE = Memory"),
        (
            "alter_table_add_column",
            f"table:{table}:column:a",
            f"ALTER TABLE {table} ADD COLUMN a UInt8",
        ),
        ("drop_table", f"table:{table}", f"DROP TABLE IF EXISTS {table}"),
    ]
    (tmp_path / "migrations" / "20990101000000_memory.sql").write_text(
        "\n".join(
            f"-- operation: {op} key={key} risk=safe\n{sql};\n" for op, key, sql in statements
        )
    )
    try:
        for node in nodes:
            node.command(f"CREATE DATABASE {local}")
            node.command(
                f"CREATE DATABASE {replicated} "
                f"ENGINE = Replicated('/chkit/{replicated}', '{{shard}}', '{{replica}}')"
            )
        result = CliRunner().invoke(app, ["migrate", "--apply", "--allow-destructive", "--json"])
        assert result.exit_code == 0, format_test_diagnostic("migrate --apply failed", result)
        assert f"{table} is a Memory table listed only on server ch1" in result.stderr
    finally:
        for node in nodes:
            node.command(f"DROP DATABASE IF EXISTS {local} SYNC")
            node.command(f"DROP DATABASE IF EXISTS {replicated} SYNC")
            node.close()
