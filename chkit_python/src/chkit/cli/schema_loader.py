from __future__ import annotations

from typing import Any

from chkit.cli.plugin_runtime import PluginRuntime
from chkit.cli.table_scope import resolve_table_scope, table_keys_from_definitions
from chkit.core.canonical import canonicalize_definitions
from chkit.core.model import ChxResolvedConfig, SchemaDefinition, configured_index_granularity
from chkit.core.schema_loader import load_schema_definitions
from chkit.plugins import ChxOnConfigLoadedContext, ChxOnSchemaLoadedContext


def load_schema(
    patterns: list[str], *, index_granularity: int | None = None
) -> list[SchemaDefinition]:
    return load_schema_definitions(patterns, index_granularity=index_granularity)


def load_schema_definitions_with_hooks(
    *,
    command: str,
    config: ChxResolvedConfig,
    config_path: str,
    flags: dict[str, Any],
    json_mode: bool,
    plugin_runtime: PluginRuntime,
    table_selector: str | None = None,
) -> list[SchemaDefinition]:
    plugin_runtime.run_on_config_loaded(
        ChxOnConfigLoadedContext(
            command=command,
            config=config,
            table_scope=resolve_table_scope(table_selector, []),
            flags=flags,
            config_path=config_path,
            options={},
        )
    )

    index_granularity = configured_index_granularity(config)
    definitions = canonicalize_definitions(
        load_schema(config.schema_, index_granularity=index_granularity),
        index_granularity=index_granularity,
    )
    return list(
        plugin_runtime.run_on_schema_loaded(
            ChxOnSchemaLoadedContext(
                command=command,
                config=config,
                table_scope=resolve_table_scope(
                    table_selector, table_keys_from_definitions(definitions)
                ),
                flags=flags,
                definitions=list(definitions),
                json_mode=json_mode,
            )
        )
    )
