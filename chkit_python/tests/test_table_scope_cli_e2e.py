from __future__ import annotations

import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from chkit.cli.main import app
from tests.e2e_testkit import resolve_live_env

CONFIG_TEMPLATE = """
from chkit import define_config

config = define_config(
    {{
        "schema": "./schema_*.py",
        "outDir": "./chkit",
        "migrationsDir": "./chkit/migrations",
        "metaDir": "./chkit/meta",
        "clickhouse": {{
            "url": {url!r},
            "username": {user!r},
            "password": {password!r},
            "database": {database!r},
        }},
    }}
)
"""

SCHEMA_TWO_TABLES = """
from chkit import ColumnDefinition, schema, table

events = table(
    database="default", name="events", engine="MergeTree",
    columns=[ColumnDefinition(name="id", type="UInt64")],
    primary_key=["id"], order_by=["id"],
)
users = table(
    database="default", name="users", engine="MergeTree",
    columns=[ColumnDefinition(name="id", type="UInt64")],
    primary_key=["id"], order_by=["id"],
)

definitions = schema(events, users)
"""

SCHEMA_TWO_TABLES_EVENTS_CHANGED = """
from chkit import ColumnDefinition, schema, table

events = table(
    database="default", name="events", engine="MergeTree",
    columns=[
        ColumnDefinition(name="id", type="UInt64"),
        ColumnDefinition(name="ts", type="DateTime"),
    ],
    primary_key=["id"], order_by=["id"],
)
users = table(
    database="default", name="users", engine="MergeTree",
    columns=[ColumnDefinition(name="id", type="UInt64")],
    primary_key=["id"], order_by=["id"],
)

definitions = schema(events, users)
"""


@pytest.fixture
def runner() -> CliRunner:
    return CliRunner()


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.chdir(tmp_path)
    env = resolve_live_env()
    config = CONFIG_TEMPLATE.format(
        url=env.clickhouse_url,
        user=env.clickhouse_user,
        password=env.clickhouse_password,
        database=env.clickhouse_database,
    )
    (tmp_path / "clickhouse.config.py").write_text(config, encoding="utf-8")
    (tmp_path / "schema_v1.py").write_text(SCHEMA_TWO_TABLES, encoding="utf-8")
    return tmp_path


def test_generate_table_scope_filters_to_one_table(
    runner: CliRunner, project: Path
) -> None:
    result = runner.invoke(app, ["generate", "--name", "init"])
    assert result.exit_code == 0, result.output

    (project / "schema_v1.py").write_text(
        SCHEMA_TWO_TABLES_EVENTS_CHANGED, encoding="utf-8"
    )

    result = runner.invoke(app, ["generate", "--dryrun", "--json"])
    payload = json.loads(result.output)
    assert payload["operationCount"] > 0

    result = runner.invoke(app, ["generate", "--dryrun", "--json", "--table", "users"])
    payload = json.loads(result.output)
    assert payload["operationCount"] == 0


def test_generate_table_scope_unknown_table_warns(
    runner: CliRunner, project: Path
) -> None:
    runner.invoke(app, ["generate", "--name", "init"])

    result = runner.invoke(
        app, ["generate", "--dryrun", "--json", "--table", "nonexistent"]
    )
    assert result.exit_code == 0
    payload = json.loads(result.output)
    assert "No tables matched selector" in payload.get("warning", "")
    assert payload["operationCount"] == 0


def test_generate_table_scope_prefix_match(
    runner: CliRunner, project: Path
) -> None:
    runner.invoke(app, ["generate", "--name", "init"])
    (project / "schema_v1.py").write_text(
        SCHEMA_TWO_TABLES_EVENTS_CHANGED, encoding="utf-8"
    )

    result = runner.invoke(
        app, ["generate", "--dryrun", "--json", "--table", "event*"]
    )
    payload = json.loads(result.output)
    assert payload["operationCount"] >= 1


def test_generate_table_scope_invalid_selector_rejected(
    runner: CliRunner, project: Path
) -> None:
    runner.invoke(app, ["generate", "--name", "init"])
    result = runner.invoke(app, ["generate", "--dryrun", "--table", "ev*ents"])
    assert result.exit_code != 0


PROBE_PLUGIN = """
import json

from chkit.core.model import MigrationOperation
from chkit.plugins import ChxPlugin, ChxPluginManifest


def _log(hook, ctx, **extra):
    scope = ctx.table_scope
    entry = {{"hook": hook, "enabled": scope.enabled, "matched": list(scope.matched_tables), **extra}}
    with open({log_path!r}, "a") as log:
        log.write(json.dumps(entry) + "\\n")


class Hooks:
    def on_config_loaded(self, ctx):
        _log("onConfigLoaded", ctx)

    def on_schema_loaded(self, ctx):
        _log("onSchemaLoaded", ctx)

    def on_plan_created(self, ctx):
        _log("onPlanCreated", ctx, ops=[op.key for op in ctx.plan.operations])
        injected = MigrationOperation(
            type="alter_table_add_column",
            key="table:default.events:column:injected",
            risk="safe",
            sql="ALTER TABLE default.events ADD COLUMN IF NOT EXISTS injected UInt8;",
        )
        return ctx.plan.model_copy(update={{"operations": [*ctx.plan.operations, injected]}})


probe = ChxPlugin(manifest=ChxPluginManifest(name="probe", api_version=1), hooks=Hooks())
"""


def test_generate_table_scope_reaches_plugin_hooks_as_in_ts(
    runner: CliRunner, project: Path
) -> None:
    runner.invoke(app, ["generate", "--name", "init"])
    log_path = project / "hooks.log"
    config_path = project / "clickhouse.config.py"
    config_path.write_text(
        PROBE_PLUGIN.format(log_path=str(log_path))
        + config_path.read_text(encoding="utf-8").replace(
            '"metaDir": "./chkit/meta",', '"metaDir": "./chkit/meta", "plugins": [probe],'
        ),
        encoding="utf-8",
    )
    (project / "schema_v1.py").write_text(
        SCHEMA_TWO_TABLES_EVENTS_CHANGED, encoding="utf-8"
    )

    result = runner.invoke(app, ["generate", "--dryrun", "--json", "--table", "users"])

    assert result.exit_code == 0, result.output
    assert json.loads(result.output)["operationCount"] == 0
    entries = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
    assert entries == [
        {"hook": "onConfigLoaded", "enabled": True, "matched": []},
        {"hook": "onSchemaLoaded", "enabled": True, "matched": ["default.users"]},
        {
            "hook": "onPlanCreated",
            "enabled": True,
            "matched": ["default.users"],
            "ops": ["table:default.events:column:ts"],
        },
    ]


def test_drift_table_scope_filters(runner: CliRunner, project: Path) -> None:
    runner.invoke(app, ["generate", "--name", "init"])

    result = runner.invoke(app, ["drift", "--json", "--table", "users"])
    assert result.exit_code == 0, result.output
    payload = json.loads(result.output)
    assert payload["drifted"] is True
    assert payload["missing"] == ["table:default.users"]
    assert payload["scope"]["matchedTables"] == ["default.users"]

    result = runner.invoke(app, ["drift", "--json", "--table", "nonexistent"])
    assert result.exit_code == 0, result.output
    payload = json.loads(result.output)
    assert payload["drifted"] is False
    assert payload["warning"] == 'No tables matched selector "nonexistent".'


def test_check_table_scope_filters_drift(
    runner: CliRunner, project: Path
) -> None:
    runner.invoke(app, ["generate", "--name", "init"])

    result = runner.invoke(app, ["check", "--json", "--table", "users"])
    assert result.exit_code == 1, result.output
    payload = json.loads(result.output)
    assert payload["failedChecks"] == ["pending_migrations", "schema_drift"]
    assert payload["driftEvaluated"] is True
    assert payload["driftReasonCounts"]["missing_object"] == 1

    result = runner.invoke(app, ["check", "--json", "--table", "nonexistent"])
    assert result.exit_code == 0, result.output
    payload = json.loads(result.output)
    assert payload["ok"] is True
    assert payload["warning"] == 'No tables matched selector "nonexistent".'
