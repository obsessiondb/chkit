from __future__ import annotations

from chkit_plugin_codegen.errors import (
    CodegenConfigError,
    CodegenError,
    UnsupportedTypeError,
)
from chkit_plugin_codegen.options import (
    CODEGEN_FLAG_MAP,
    CODEGEN_FLAGS,
    CodegenOptions,
    PluginConfig,
    normalize_codegen_options,
)
from chkit_plugin_codegen.plugin import codegen, create_codegen_plugin
from chkit_plugin_codegen.type_artifacts import (
    GenerateTypeArtifactsOutput,
    MapColumnTypeResult,
    generate_type_artifacts,
    map_column_type,
)
from chkit_plugin_codegen.types import (
    CodegenFinding,
    CodegenFindingCode,
    ResolvedTableName,
)

__all__ = [
    "CODEGEN_FLAGS",
    "CODEGEN_FLAG_MAP",
    "CodegenConfigError",
    "CodegenError",
    "CodegenFinding",
    "CodegenFindingCode",
    "CodegenOptions",
    "GenerateTypeArtifactsOutput",
    "MapColumnTypeResult",
    "PluginConfig",
    "ResolvedTableName",
    "UnsupportedTypeError",
    "codegen",
    "create_codegen_plugin",
    "generate_type_artifacts",
    "map_column_type",
    "normalize_codegen_options",
]
