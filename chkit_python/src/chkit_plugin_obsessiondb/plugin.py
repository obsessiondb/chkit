"""Build the ``ChxPlugin`` object that registers the ObsessionDB hooks.

The factory ``obsessiondb()`` is what the user puts in their
``clickhouse.config.py`` ``plugins`` list. It contributes:

- ``on_schema_loaded`` — auto-rewrites ``Shared*`` engines + strips
  cloud-only settings when the target isn't an ObsessionDB host.
- ``on_before_plugin_command`` — the deprecation of the backfill
  commands' ``--local``.
"""

from __future__ import annotations

import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from chkit.cli.shared_engine_flags import (
    FORCE_SHARED_ENGINES_HELP,
    NO_SHARED_ENGINES_HELP,
)
from chkit.core import load_schema_definitions
from chkit.plugins import (
    ChxCheckFinding,
    ChxOnBeforePluginCommandContext,
    ChxOnBeforePluginCommandResult,
    ChxOnBeforePluginCommandUnhandled,
    ChxOnCheckContext,
    ChxOnCheckReportContext,
    ChxOnCheckResult,
    ChxOnPlanCreatedContext,
    ChxOnSchemaLoadedContext,
    ChxPlugin,
    ChxPluginManifest,
)
from chkit_plugin_obsessiondb.engine import (
    find_distributed_tables,
    is_obsessiondb_target,
    resolve_strip_behavior,
    rewrite_shared_engines,
    storage_policy_change_errors,
    with_obsessiondb_storage_policy,
)

LOCAL_FLAG_DEPRECATION = (
    "Deprecated: backfills always run locally, so --local does nothing. "
    "The next release removes it."
)


@dataclass(frozen=True, slots=True)
class ObsessionDBPluginOptions:
    """Plugin factory options. Reserved for future tunables."""


@dataclass
class _ObsessionDBHooks:
    """Concrete hook object the plugin runtime introspects via ``hasattr``."""

    json_mode_default: bool = False

    def on_before_plugin_command(
        self, ctx: ChxOnBeforePluginCommandContext
    ) -> ChxOnBeforePluginCommandResult:
        if ctx.target_plugin == "backfill" and ctx.flags.get("--local") is True:
            print(LOCAL_FLAG_DEPRECATION, file=sys.stderr)
        return ChxOnBeforePluginCommandUnhandled()

    def on_schema_loaded(
        self, ctx: ChxOnSchemaLoadedContext
    ) -> list[Any] | None:
        flags = dict(ctx.flags) if ctx.flags else {}
        if not resolve_strip_behavior(ctx.config, flags):
            distributed = find_distributed_tables(list(ctx.definitions))
            if distributed:
                raise ValueError("\n".join(distributed))
            if is_obsessiondb_target(ctx.config, flags):
                return with_obsessiondb_storage_policy(list(ctx.definitions))
            return None

        result = rewrite_shared_engines(list(ctx.definitions))
        if not ctx.json_mode:
            if result.count > 0:
                print(
                    f"obsessiondb: Rewrote {result.count} Shared engine(s) "
                    f"to standard ClickHouse equivalents."
                )
            if result.stripped_settings:
                unique = sorted(set(result.stripped_settings))
                print(
                    f"obsessiondb: Stripped cloud-only setting(s): "
                    f"{', '.join(unique)}"
                )
        return result.definitions

    def on_snapshot_loaded(self, ctx: ChxOnSchemaLoadedContext) -> list[Any]:
        # The same settings rewrite as on_schema_loaded, without its notices
        # and checks: they are about the schema, not about the last snapshot.
        flags = dict(ctx.flags) if ctx.flags else {}
        if resolve_strip_behavior(ctx.config, flags):
            return rewrite_shared_engines(list(ctx.definitions)).definitions
        if is_obsessiondb_target(ctx.config, flags):
            return with_obsessiondb_storage_policy(list(ctx.definitions))
        return list(ctx.definitions)

    def on_plan_created(self, ctx: ChxOnPlanCreatedContext) -> Any:
        flags = dict(ctx.flags) if ctx.flags else {}
        if not is_obsessiondb_target(ctx.config, flags):
            return None
        errors = storage_policy_change_errors(ctx.plan)
        if errors:
            raise ValueError("\n".join(errors))
        return None

    def on_check(self, ctx: ChxOnCheckContext) -> ChxOnCheckResult | None:
        # Same target decision as on_schema_loaded: ObsessionDB host or
        # --force-shared-engines.
        flags = dict(ctx.flags) if ctx.flags else {}
        if resolve_strip_behavior(ctx.config, flags):
            return None
        definitions = load_schema_definitions(
            list(ctx.config.schema_), cwd=Path(ctx.config_path).resolve().parent
        )
        findings = [
            ChxCheckFinding(
                code="obsessiondb_distributed_unsupported",
                message=message,
                severity="error",
            )
            for message in find_distributed_tables(definitions)
        ]
        return ChxOnCheckResult(
            plugin="obsessiondb", evaluated=True, ok=not findings, findings=findings
        )

    def on_check_report(self, ctx: ChxOnCheckReportContext) -> None:
        if ctx.result.ok:
            return
        for finding in ctx.result.findings:
            ctx.print(f"obsessiondb: {finding.message}")


def create_obsessiondb_plugin(
    _options: ObsessionDBPluginOptions | None = None,
) -> ChxPlugin:
    """Return a ``ChxPlugin`` for inclusion in ``config.plugins``."""
    return ChxPlugin(
        manifest=ChxPluginManifest(name="obsessiondb", api_version=1),
        hooks=_ObsessionDBHooks(),
        extend_commands=[
            # Mirror of the TS shared-engine override flags. Only `generate` and
            # `snapshot rebuild` run the on_schema_loaded hooks, so only they act
            # on these flags (chkit-py declares them as Typer options on those two
            # commands; see chkit.cli.shared_engine_flags).
            {
                "command": ["generate", "migrate", "status", "drift", "check", "snapshot"],
                "flags": [
                    {
                        "name": "--force-shared-engines",
                        "type": "boolean",
                        "description": FORCE_SHARED_ENGINES_HELP,
                    },
                    {
                        "name": "--no-shared-engines",
                        "type": "boolean",
                        "description": NO_SHARED_ENGINES_HELP,
                    },
                ],
            },
            {
                "command": ["backfill"],
                "flags": [
                    {
                        "name": "--local",
                        "type": "boolean",
                        "description": "Deprecated: backfills always run locally",
                    },
                ],
            },
        ],
    )


def obsessiondb(
    options: ObsessionDBPluginOptions | None = None,
) -> ChxPlugin:
    """Public factory matching the TS ``obsessiondb()`` registration helper."""
    return create_obsessiondb_plugin(options)
