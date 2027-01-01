from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from chkit import __version__
from chkit.cli.shared_engine_flags import (
    FORCE_SHARED_ENGINES_HELP,
    NO_SHARED_ENGINES_HELP,
)
from chkit.core import load_schema_definitions
from chkit.plugins import (
    ChxCheckFinding,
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


@dataclass(frozen=True, slots=True)
class ObsessionDBPluginOptions:
    pass


@dataclass
class _ObsessionDBHooks:
    json_mode_default: bool = False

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
    return ChxPlugin(
        manifest=ChxPluginManifest(name="obsessiondb", api_version=1, version=__version__),
        hooks=_ObsessionDBHooks(),
        extend_commands=[
            # Only `generate` and `snapshot rebuild` act on these flags.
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
        ],
    )


def obsessiondb(
    options: ObsessionDBPluginOptions | None = None,
) -> ChxPlugin:
    return create_obsessiondb_plugin(options)
