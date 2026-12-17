"""Tests for the `chkit_plugin_obsessiondb` plugin factory and its schema hook."""

from __future__ import annotations

import pytest

from chkit import ColumnDefinition, __version__, table
from chkit.cli.plugin_runtime import load_plugin_runtime
from chkit.cli.table_scope import TableScope
from chkit.core.model import (
    ChxResolvedCheckConfig,
    ChxResolvedClickHouseConfig,
    ChxResolvedConfig,
    ChxResolvedSafetyConfig,
)
from chkit.plugins import (
    ChxOnSchemaLoadedContext,
    ChxPluginManifest,
)
from chkit_plugin_obsessiondb import (
    create_obsessiondb_plugin,
    obsessiondb,
)

# ---------- plugin factory ----------


def test_obsessiondb_returns_valid_plugin() -> None:
    plugin = obsessiondb()
    assert plugin.manifest == ChxPluginManifest(
        name="obsessiondb", api_version=1, version=__version__
    )
    assert plugin.hooks is not None
    assert hasattr(plugin.hooks, "on_schema_loaded")


def test_create_obsessiondb_plugin_can_be_loaded_by_runtime() -> None:
    runtime = load_plugin_runtime([create_obsessiondb_plugin()])
    assert [e.plugin.manifest.name for e in runtime.plugins] == ["obsessiondb"]


# ---------- hook integration ----------


def _config(url: str | None = None) -> ChxResolvedConfig:
    ch = (
        ChxResolvedClickHouseConfig(
            url=url, username="default", password="", database="default", secure=False
        )
        if url is not None
        else None
    )
    return ChxResolvedConfig(
        schema_=["./schema.py"],
        out_dir="./chkit",
        migrations_dir="./chkit/migrations",
        meta_dir="./chkit/meta",
        check=ChxResolvedCheckConfig(
            fail_on_pending=False, fail_on_checksum_mismatch=True, fail_on_drift=False
        ),
        safety=ChxResolvedSafetyConfig(allow_destructive=False),
        clickhouse=ch,
    )


def test_on_schema_loaded_strips_shared_engine_for_local_target(
    capsys: pytest.CaptureFixture[str],
) -> None:
    runtime = load_plugin_runtime([obsessiondb()])
    t = table(
        database="db",
        name="events",
        engine="SharedMergeTree",
        columns=[ColumnDefinition(name="id", type="UInt64")],
        primary_key=["id"],
        order_by=["id"],
    )
    out = runtime.run_on_schema_loaded(
        ChxOnSchemaLoadedContext(
            command="generate",
            config=_config(url="http://localhost:8123"),
            table_scope=TableScope(enabled=False),
            flags={},
            definitions=[t],
            json_mode=False,
        )
    )
    assert len(out) == 1
    assert out[0].engine == "MergeTree"
    assert "Rewrote 1 Shared engine" in capsys.readouterr().out


def test_on_schema_loaded_keeps_shared_engine_on_obsessiondb(
    capsys: pytest.CaptureFixture[str],
) -> None:
    runtime = load_plugin_runtime([obsessiondb()])
    t = table(
        database="db",
        name="events",
        engine="SharedMergeTree",
        columns=[ColumnDefinition(name="id", type="UInt64")],
        primary_key=["id"],
        order_by=["id"],
    )
    out = runtime.run_on_schema_loaded(
        ChxOnSchemaLoadedContext(
            command="generate",
            config=_config(url="https://x.obsessiondb.com"),
            table_scope=TableScope(enabled=False),
            flags={},
            definitions=[t],
            json_mode=False,
        )
    )
    assert out[0].engine == "SharedMergeTree"
    assert "Rewrote" not in capsys.readouterr().out


def test_on_schema_loaded_silent_under_json_mode(
    capsys: pytest.CaptureFixture[str],
) -> None:
    runtime = load_plugin_runtime([obsessiondb()])
    t = table(
        database="db",
        name="events",
        engine="SharedMergeTree",
        columns=[ColumnDefinition(name="id", type="UInt64")],
        primary_key=["id"],
        order_by=["id"],
    )
    out = runtime.run_on_schema_loaded(
        ChxOnSchemaLoadedContext(
            command="generate",
            config=_config(url="http://localhost:8123"),
            table_scope=TableScope(enabled=False),
            flags={},
            definitions=[t],
            json_mode=True,
        )
    )
    assert out[0].engine == "MergeTree"
    assert "Rewrote" not in capsys.readouterr().out
