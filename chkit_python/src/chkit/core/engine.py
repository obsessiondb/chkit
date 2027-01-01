from __future__ import annotations

import re
from typing import Final

from chkit.core.key_clause import split_top_level_comma
from chkit.core.sql_lexer import js_regex, js_trim

# The non-MergeTree engines ClickHouse registers with supports_sort_order.
_NON_MERGE_TREE_SORT_ORDER_ENGINES: Final[frozenset[str]] = frozenset(
    {
        "AzureBlobStorage",
        "COSN",
        "EmbeddedRocksDB",
        "GCS",
        "HDFS",
        "Hive",
        "Iceberg",
        "IcebergAzure",
        "IcebergHDFS",
        "IcebergLocal",
        "IcebergS3",
        "KeeperMap",
        "MaterializedPostgreSQL",
        "OSS",
        "Redis",
        "S3",
    }
)

_DISTRIBUTED_NAME_ARGUMENTS: Final[int] = 3

_ENGINE_NAME: Final[re.Pattern[str]] = re.compile(js_regex(r"^\s*([A-Za-z_][A-Za-z0-9_]*)"))
_DISTRIBUTED_ARGS: Final[re.Pattern[str]] = re.compile(
    js_regex(r"^\s*Distributed\s*\(([\s\S]*)\)\s*$")
)
_PLAIN_IDENTIFIER: Final[re.Pattern[str]] = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_QUOTED_IDENTIFIER: Final[re.Pattern[str]] = re.compile(r"^([`\"])((?:(?!\1).|\1\1)*)\1$")


def engine_name(engine: str) -> str:
    match = _ENGINE_NAME.match(engine)
    return match.group(1) if match else ""


def is_merge_tree_engine(engine: str) -> bool:
    return engine_name(engine).endswith("MergeTree")


def supports_sort_order(engine: str) -> bool:
    return (
        is_merge_tree_engine(engine)
        or engine_name(engine) in _NON_MERGE_TREE_SORT_ORDER_ENGINES
    )


_REPLICATED_ENGINE_NAME: Final[re.Pattern[str]] = re.compile(
    js_regex(r"^\s*Replicated([A-Za-z0-9_]*MergeTree)")
)
_REPLICATION_ARGUMENTS: Final[int] = 2
_REPLICATION_ARGUMENT: Final[re.Pattern[str]] = re.compile(
    js_regex(r"^(?:'(?:[^'\\]|\\[\s\S]|'')*'|\$([A-Za-z0-9_]*)\$[\s\S]*\$\1\$)$")
)


def replicated_engine_as_shared(engine: str) -> str | None:
    # ObsessionDB and ClickHouse Cloud drop the Keeper path and replica name.
    match = _REPLICATED_ENGINE_NAME.match(engine)
    if match is None:
        return None
    rest = js_trim(engine[match.end() :])
    if rest and not (rest.startswith("(") and rest.endswith(")")):
        return None
    inner = rest[1:-1]
    args = split_top_level_comma(inner) if js_trim(inner) else []
    if (
        len(args) >= _REPLICATION_ARGUMENTS
        and _REPLICATION_ARGUMENT.match(args[0]) is not None
        and _REPLICATION_ARGUMENT.match(args[1]) is not None
    ):
        args = args[_REPLICATION_ARGUMENTS:]
    return f"{match.group(1)}({', '.join(args)})"


def is_distributed_engine(engine: str) -> bool:
    return engine_name(engine) == "Distributed"


def normalize_distributed_engine(engine: str) -> str:
    match = _DISTRIBUTED_ARGS.match(engine)
    if match is None:
        return js_trim(engine)
    args = [
        _quote_identifier_argument(arg) if index < _DISTRIBUTED_NAME_ARGUMENTS else arg
        for index, arg in enumerate(split_top_level_comma(match.group(1)))
    ]
    return f"Distributed({', '.join(args)})"


def _quote_identifier_argument(arg: str) -> str:
    quoted = _QUOTED_IDENTIFIER.match(arg)
    if quoted is not None:
        quote = quoted.group(1)
        name = quoted.group(2).replace(quote * 2, quote)
    elif _PLAIN_IDENTIFIER.match(arg):
        name = arg
    else:
        return arg
    escaped = name.replace("\\", "\\\\").replace("'", "\\'")
    return f"'{escaped}'"
