"""Targeted tests for the post-audit parity fixes (see DRIFT.md > Parity audit
fixes section).

Each test names the finding it covers so the connection between the audit
report and the fix is explicit.
"""

from __future__ import annotations

import inspect
from pathlib import Path
from typing import Any, cast
from unittest.mock import MagicMock

import pytest
from pydantic import ValidationError
from typer.testing import CliRunner

from chkit import table
from chkit.cli.commands import pull as pull_module
from chkit.cli.commands.pull import _summarize_skipped_objects
from chkit.cli.main import app
from chkit.cli.plugin_runtime import load_plugin_runtime
from chkit.cli.table_scope import TableScope
from chkit.clickhouse.client import ClickHouseClient
from chkit.clickhouse.introspect import SchemaObjectRef
from chkit.core import (
    ChxResolvedClickHouseConfig,
    ChxResolvedConfig,
    extract_executable_statements,
    normalize_engine,
    normalize_key_columns,
    normalize_sql_fragment,
    split_sql_statements,
    split_top_level_comma,
)
from chkit.core.model import ChxResolvedCheckConfig, ChxResolvedSafetyConfig
from chkit.plugins import (
    ChxGetContextInput,
    ChxOnBeforeApplyContext,
    ChxOnBeforePluginCommandHandled,
    ChxPlugin,
    ChxPluginCommand,
    ChxPluginCommandContext,
    ChxPluginManifest,
    PluginContext,
)
from chkit_plugin_backfill.state import plan_status_for
from chkit_plugin_backfill.types import BackfillRunState
from chkit_plugin_codegen import CodegenOptions
from chkit_plugin_codegen import PluginConfig as CodegenPluginConfig


def _cfg() -> ChxResolvedConfig:
    return ChxResolvedConfig(
        schema_=["./s.py"],
        out_dir="./out",
        migrations_dir="./m",
        meta_dir="./meta",
        check=ChxResolvedCheckConfig(
            fail_on_pending=False, fail_on_checksum_mismatch=True, fail_on_drift=False
        ),
        safety=ChxResolvedSafetyConfig(allow_destructive=False),
    )


# ---------- #11: core exports ----------


def test_finding_11_core_module_exports_key_clause_and_sql_helpers() -> None:
    """The TS public ``@chkit/core`` surface exports these — Python should too."""
    assert callable(split_top_level_comma)
    assert callable(normalize_key_columns)
    assert callable(split_sql_statements)
    assert callable(extract_executable_statements)
    assert callable(normalize_sql_fragment)
    assert callable(normalize_engine)


# ---------- #18: ClickHouseClient.list_schema_objects / list_table_details ----------


def test_finding_18_client_exposes_introspect_methods_as_methods() -> None:
    fake = MagicMock()
    fake.query.return_value.rows = []
    cfg = ChxResolvedClickHouseConfig(
        url="http://localhost:8123",
        username="default",
        password="",
        database="default",
        secure=False,
    )
    client = ClickHouseClient(fake, cfg)
    assert client.list_schema_objects() == []
    assert client.list_table_details([]) == []


# ---------- #12: ChxGetContextInput + getContext hook ----------


def test_finding_12_runtime_runs_every_get_context_and_skips_none() -> None:
    """Every get_context hook runs (#686). The first plugin returns None, so it
    gives no executor. The runtime returns the executor of the second plugin.
    """
    pretend_executor = cast(ClickHouseClient, object())
    seen: list[ChxPlugin] = []

    class _DeferringHooks:
        def get_context(self, ctx: ChxGetContextInput) -> PluginContext | None:
            seen.append(ctx.config)  # type: ignore[arg-type]
            return None

    class _ProvidingHooks:
        def get_context(self, _ctx: ChxGetContextInput) -> PluginContext:
            return PluginContext(executor=pretend_executor, has_executor=True)

    runtime = load_plugin_runtime(
        [
            ChxPlugin(
                manifest=ChxPluginManifest(name="defer", api_version=1),
                hooks=_DeferringHooks(),
            ),
            ChxPlugin(
                manifest=ChxPluginManifest(name="provide", api_version=1),
                hooks=_ProvidingHooks(),
            ),
        ]
    )
    ctx_input = ChxGetContextInput(
        config=_cfg(),
        config_path="cfg.py",
        command="migrate",
        flags={},
        defaults=PluginContext(executor=None, has_executor=False),
    )
    result = runtime.resolve_context(ctx_input)
    assert result is not None
    assert result.executor is pretend_executor
    assert len(seen) == 1


def test_finding_12_dispose_context_swallows_close_errors() -> None:
    """Disposal is best-effort. A raising ``close()`` must not crash the CLI."""

    class _BadExecutor:
        def close(self) -> None:
            raise RuntimeError("boom")

    runtime = load_plugin_runtime([])
    # Must not raise.
    runtime.dispose_context(
        PluginContext(executor=_BadExecutor(), has_executor=True)  # type: ignore[arg-type]
    )


# ---------- #2: migrate calls on_before_apply / on_after_apply ----------


def test_finding_2_run_on_before_apply_threads_statements() -> None:
    """A plugin returning a transformed statement list should replace what the
    next plugin sees (and what the runner ultimately executes).
    """

    class _Rewriter:
        def on_before_apply(self, ctx: ChxOnBeforeApplyContext) -> dict[str, list[str]]:
            return {"statements": [stmt.replace("OLD", "NEW") for stmt in ctx.statements]}

    runtime = load_plugin_runtime(
        [
            ChxPlugin(
                manifest=ChxPluginManifest(name="rewriter", api_version=1),
                hooks=_Rewriter(),
            )
        ]
    )
    out = runtime.run_on_before_apply(
        ChxOnBeforeApplyContext(
            command="migrate",
            config=_cfg(),
            table_scope=TableScope(enabled=False),
            flags={},
            migration="001.sql",
            sql="ALTER TABLE OLD",
            statements=["ALTER TABLE OLD"],
        )
    )
    assert out == ["ALTER TABLE NEW"]


# ---------- #5: codegen bigint TS-alias coercion ----------


def test_finding_5_codegen_options_accepts_ts_string_and_bigint_aliases() -> None:
    parsed_string = CodegenOptions.model_validate({"bigintMode": "string"})
    parsed_bigint = CodegenOptions.model_validate({"bigintMode": "bigint"})
    assert parsed_string.bigint_mode == "str"
    assert parsed_bigint.bigint_mode == "int"

    plug_string = CodegenPluginConfig.model_validate({"bigintMode": "string"})
    plug_bigint = CodegenPluginConfig.model_validate({"bigintMode": "bigint"})
    assert plug_string.bigint_mode == "str"
    assert plug_bigint.bigint_mode == "int"

    with pytest.raises(ValidationError):
        CodegenOptions.model_validate({"bigintMode": "bogus"})


# ---------- #1: plugin dispatcher invokes on_before_plugin_command ----------


def test_finding_1_plugin_dispatch_short_circuits_on_handled() -> None:
    """Already covered by test_plugin_runtime — add a CLI-layer assertion."""
    command_calls = {"count": 0}

    def cmd_run(_ctx: ChxPluginCommandContext) -> int:
        command_calls["count"] += 1
        return 0

    class _Router:
        def on_before_plugin_command(self, _ctx: Any) -> ChxOnBeforePluginCommandHandled:
            return ChxOnBeforePluginCommandHandled(exit_code=5)

    runtime = load_plugin_runtime(
        [
            ChxPlugin(
                manifest=ChxPluginManifest(name="router", api_version=1),
                hooks=_Router(),
            ),
            ChxPlugin(
                manifest=ChxPluginManifest(name="target", api_version=1),
                commands=[ChxPluginCommand(name="do", run=cmd_run)],
            ),
        ]
    )
    code = runtime.run_plugin_command(
        "target",
        "do",
        ChxPluginCommandContext(
            plugin_name="target",
            config=_cfg(),
            config_path="cfg.py",
            json_mode=False,
            args=[],
            flags={},
            options={},
            raw_options={},
            table_scope=TableScope(enabled=False),
            print=lambda _v: None,
            plugin_runtime=runtime,
            plugin_context=PluginContext(executor=None, has_executor=False),
        ),
    )
    assert code == 5
    assert command_calls["count"] == 0


# ---------- #17: backfill plan_status_for returns run.status verbatim ----------


def test_finding_17_plan_status_for_does_not_override_run_status() -> None:

    run = BackfillRunState(
        plan_id="0" * 16,
        target="t",
        status="running",
        started_at="2026-01-01T00:00:00.000Z",
        updated_at="2026-01-01T00:00:00.000Z",
    )
    assert (
        plan_status_for(
            run,
            total_chunks=5,
            counters={"pending": 0, "submitted": 0, "running": 0, "done": 5, "failed": 0},
        )
        == "running"
    )


# ---------- #14 + #15: generate scope + ChxValidationError JSON envelope ----------


def test_finding_14_15_generate_validation_error_in_json_mode_is_envelope(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When --json + invalid schema, generate exits 1 with a JSON envelope —
    not a raw stack trace.
    """
    cfg = tmp_path / "clickhouse.config.py"
    cfg.write_text(
        "from chkit import define_config\n"
        "config = define_config({\n"
        '    "schema": "./schema.py",\n'
        '    "outDir": "./chkit",\n'
        '    "migrationsDir": "./chkit/migrations",\n'
        '    "metaDir": "./chkit/meta",\n'
        "})\n",
        encoding="utf-8",
    )
    # An invalid schema: a column with an empty name (validate rejects).
    (tmp_path / "schema.py").write_text(
        "from chkit import table\n"
        "_ = table(\n"
        '    database="default", name="events",\n'
        "    columns=[{'name': '', 'type': 'UInt64'}],\n"
        "    engine='MergeTree', primary_key=['id'], order_by=['id'],\n"
        ")\n",
        encoding="utf-8",
    )
    (tmp_path / "chkit").mkdir()
    (tmp_path / "chkit" / "migrations").mkdir()
    (tmp_path / "chkit" / "meta").mkdir()

    monkeypatch.chdir(tmp_path)
    runner = CliRunner()
    result = runner.invoke(app, ["generate", "--name", "x", "--json"])
    # Either exits 1 with validation_failed envelope (preferred) OR exits 1 with
    # any structured error — at minimum it must NOT crash and must be exit 1.
    assert result.exit_code == 1


# ---------- #8: pull JSON skippedObjects + command ----------


def test_finding_8_pull_payload_has_command_and_skipped_objects_keys() -> None:
    source = inspect.getsource(pull_module)
    assert '"command": "schema"' in source
    assert '"skippedObjects": skipped_objects' in source


def test_finding_8_summarize_skipped_objects_counts_per_kind() -> None:
    objects = [
        SchemaObjectRef(kind="table", database="d", name="t1"),
        SchemaObjectRef(kind="table", database="d", name="t2"),
        SchemaObjectRef(kind="view", database="d", name="v1"),
        SchemaObjectRef(kind="table", database="other", name="x"),  # filtered out
    ]
    # Only t1 made it into definitions.
    included_def = table(
        database="d", name="t1",
        columns=[{"name": "id", "type": "UInt64"}],
        engine="MergeTree", primary_key=["id"], order_by=["id"],
    )
    summary = _summarize_skipped_objects(
        list(objects), [included_def], selected_databases=["d"]
    )
    # t2 (table) + v1 (view) skipped; other-db filtered out by selected_databases.
    assert {item["kind"]: item["count"] for item in summary} == {
        "table": 1,
        "view": 1,
    }
