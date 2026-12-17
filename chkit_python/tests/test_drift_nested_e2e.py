"""Port of ``packages/cli/src/test/drift-nested.e2e.test.ts`` (#867)."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from chkit.cli.main import app
from chkit.clickhouse.client import ClickHouseClient
from chkit.clickhouse.ddl_propagation import wait_for_ddl_propagation
from chkit.core.model import ChxResolvedClickHouseConfig
from tests.e2e_testkit import (
    create_journal_table_name,
    create_prefix,
    format_test_diagnostic,
    poll_until,
    quote_ident,
    resolve_live_env,
)

_ON_OBSESSIONDB = os.environ.get("CHKIT_E2E_TARGET") == "obsessiondb"


def test_nested_drift_compares_flattened_leaves_and_whole_columns(  # noqa: PLR0915
    ch_client: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = ch_client._client
    env = resolve_live_env()
    database = env.clickhouse_database
    prefix = create_prefix("drift_nested")
    flat = f"{prefix}flat"
    whole = f"{prefix}whole"
    journal = create_journal_table_name("drift_nested_py")
    flat_obj = f"{quote_ident(database)}.{quote_ident(flat)}"
    whole_obj = f"{quote_ident(database)}.{quote_ident(whole)}"
    selector = ["--table", f"{database}.{prefix}*", "--json"]
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("CHKIT_JOURNAL_TABLE", journal)
    runner = CliRunner()
    (tmp_path / "schema.py").write_text(f"""\
from chkit import schema, table

definitions = schema(
    table(database={database!r}, name={flat!r}, engine='MergeTree()', order_by=['id'], columns=[
        {{'name': 'id', 'type': 'UInt64'}},
        {{'name': 'n', 'type': 'Nested(x UInt32, y Nullable(String), `z z` LowCardinality(String))',
          'comment': 'nested', 'codec': {{'kind': 'ZSTD', 'level': 3}}}},
    ]),
    table(database={database!r}, name={whole!r}, engine='MergeTree()', order_by=['id'], columns=[
        {{'name': 'id', 'type': 'UInt64'}},
        {{'name': 'n', 'type': 'Nested(x UInt32, y String)'}},
    ]),
)
""")
    (tmp_path / "clickhouse.config.py").write_text(
        "from chkit import define_config\n\nconfig = define_config("
        + json.dumps({
            "schema": "./schema.py",
            "outDir": "./chkit",
            "migrationsDir": "./chkit/migrations",
            "metaDir": "./chkit/meta",
            "clickhouse": {
                "url": env.clickhouse_url,
                "username": env.clickhouse_user,
                "password": env.clickhouse_password,
                "database": database,
            },
        })
        + ")\n"
    )

    def drift() -> dict[str, Any]:
        result = runner.invoke(app, ["drift", "--live", *selector])
        assert result.exit_code == 0, format_test_diagnostic("drift failed", result)
        return dict(json.loads(result.stdout))

    def check(exit_code: int) -> dict[str, Any]:
        result = runner.invoke(app, ["check", "--strict", "--live", *selector])
        assert result.exit_code == exit_code, format_test_diagnostic("check --strict", result)
        return dict(json.loads(result.stdout))

    def read_columns() -> dict[tuple[str, str], str]:
        rows = client.query(
            "SELECT table, name, type FROM system.columns "
            f"WHERE database = '{database}' AND table IN ('{flat}', '{whole}')"
        ).result_rows
        return {(table, name): type_ for table, name, type_ in rows}

    def columns_changed(columns: dict[tuple[str, str], str]) -> bool:
        return (
            (flat, "n.y") not in columns
            and (flat, "n.w") in columns
            and columns.get((flat, "n.x")) == "Array(UInt64)"
            and (_ON_OBSESSIONDB or columns.get((whole, "n")) == "Nested(x UInt64, y String)")
        )

    chkit_config = ChxResolvedClickHouseConfig(
        url=env.clickhouse_url,
        username=env.clickhouse_user,
        password=env.clickhouse_password,
        database=database,
        secure=env.clickhouse_url.startswith("https:"),
    )

    def alter(statement: str, kind: str, table: str, column: str) -> None:
        client.command(statement)
        with ClickHouseClient.connect(chkit_config) as waiter:
            wait_for_ddl_propagation(
                waiter, kind, f"table:{database}.{table}:column:{column}", statement=statement
            )

    try:
        # Create the unflattened table out of band as the setting isn't stored.
        client.command(
            f"CREATE TABLE {whole_obj} (id UInt64, n Nested(x UInt32, y String)) "
            "ENGINE = MergeTree() ORDER BY id SETTINGS flatten_nested = 0"
        )
        generated = runner.invoke(app, ["generate", "--name", "nested", "--json"])
        assert generated.exit_code == 0, format_test_diagnostic("generate failed", generated)
        migrated = runner.invoke(app, ["migrate", "--execute", "--json"])
        for _ in range(2):
            if migrated.exit_code == 0:
                break
            time.sleep(2)
            migrated = runner.invoke(app, ["migrate", "--execute", "--json"])
        assert migrated.exit_code == 0, format_test_diagnostic("migrate --execute failed", migrated)
        stored = poll_until(
            read_columns, lambda columns: (flat, "n.x") in columns and (whole, "n") in columns
        )
        assert (flat, "n.x") in stored, stored
        assert (whole, "n") in stored, stored

        clean = drift()
        assert clean["drifted"] is False
        assert clean["tableDrift"] == []
        clean_check = check(0)
        assert clean_check["ok"] is True
        assert clean_check["drifted"] is False
        assert clean_check["failedChecks"] == []

        # Wait for each ALTER on every replica before issuing the next (#709).
        alter(f"ALTER TABLE {flat_obj} MODIFY COLUMN `n.x` Array(UInt64)",
              "alter_table_modify_column", flat, "n.x")
        alter(f"ALTER TABLE {flat_obj} DROP COLUMN `n.y`", "alter_table_drop_column", flat, "n.y")
        alter(f"ALTER TABLE {flat_obj} ADD COLUMN `n.w` Array(String)",
              "alter_table_add_column", flat, "n.w")
        # ObsessionDB splits the whole column into its leaves on this ALTER (#930),
        # so there the table stays as declared and must not drift.
        if not _ON_OBSESSIONDB:
            alter(f"ALTER TABLE {whole_obj} MODIFY COLUMN n Nested(x UInt64, y String)",
                  "alter_table_modify_column", whole, "n")
        stored = poll_until(read_columns, columns_changed)
        assert columns_changed(stored), stored

        changed = drift()
        assert changed["drifted"] is True
        flat_drift, *whole_drifts = changed["tableDrift"]
        assert flat_drift["table"] == f"{database}.{flat}"
        assert flat_drift["reasonCodes"] == ["missing_column", "extra_column", "changed_column"]
        assert flat_drift["missingColumns"] == ["n.y"]
        assert flat_drift["extraColumns"] == ["n.w"]
        assert flat_drift["changedColumns"] == ["n.x"]
        assert len(whole_drifts) == (0 if _ON_OBSESSIONDB else 1)
        for whole_drift in whole_drifts:
            assert whole_drift["table"] == f"{database}.{whole}"
            assert whole_drift["reasonCodes"] == ["changed_column"]
            assert whole_drift["missingColumns"] == []
            assert whole_drift["extraColumns"] == []
            assert whole_drift["changedColumns"] == ["n"]
        strict = check(1)
        assert strict["ok"] is False
        assert strict["drifted"] is True
        assert strict["failedChecks"] == ["schema_drift"]
    finally:
        client.command(f"DROP TABLE IF EXISTS {flat_obj}")
        client.command(f"DROP TABLE IF EXISTS {whole_obj}")
        client.command(f"DROP TABLE IF EXISTS {quote_ident(database)}.{quote_ident(journal)}")
