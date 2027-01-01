from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Annotated, Any

import typer

from chkit.cli.command_target import (
    exit_no_target,
    open_client,
    resolve_plugin_executor,
)
from chkit.cli.config_loader import load_config, loaded_config_path
from chkit.cli.hook_flags import passed_flags
from chkit.cli.json_output import emit_json_error, json_error_code
from chkit.cli.plugin_runtime import load_plugin_runtime
from chkit.clickhouse.client import ClickHouseJsonQueryResult, clickhouse_error_message
from chkit.core.jsnum import js_number_to_string
from chkit.core.model import ChxConfigEnv
from chkit.core.sql_lexer import js_regex, js_trim
from chkit.plugins import ChxPlugin

DEFAULT_SHOWN_ROW_LIMIT = 25
EXPECTED_TOKEN_CAP = 8

_INJECTED_FORMAT_RE = re.compile(
    js_regex(r"\s+FORMAT\s+JSON(?:EachRow)?\b"), re.IGNORECASE
)
_EXPECTED_ONE_OF_RE = re.compile(r"Expected one of: ([^.]*)\.")


class QueryArgumentError(ValueError):
    pass


def clean_query_error(error: BaseException) -> BaseException:
    if not isinstance(error, Exception):
        return error
    original = clickhouse_error_message(error)
    message = _INJECTED_FORMAT_RE.sub("", original)

    def _truncate_expected(match: re.Match[str]) -> str:
        tokens = [t for t in (js_trim(t) for t in match.group(1).split(",")) if t]
        if len(tokens) <= EXPECTED_TOKEN_CAP:
            return f"Expected one of: {', '.join(tokens)}."
        shown = ", ".join(tokens[:EXPECTED_TOKEN_CAP])
        return (
            f"Expected one of: {shown}, … "
            f"({len(tokens) - EXPECTED_TOKEN_CAP} more)."
        )

    message = _EXPECTED_ONE_OF_RE.sub(_truncate_expected, message)
    if message == original:
        return error
    return RuntimeError(js_trim(message))


# Pydantic dumps the extra keys after the declared ones.
_ENVELOPE_KEY_ORDER = (
    "data",
    "meta",
    "totals",
    "extremes",
    "rows",
    "rows_before_limit_at_least",
    "rows_before_aggregation",
    "statistics",
    "query_id",
)


def format_query_json(payload: ClickHouseJsonQueryResult) -> str:
    rank = {key: index for index, key in enumerate(_ENVELOPE_KEY_ORDER)}
    unknown = rank["statistics"] - 0.5
    dumped = payload.model_dump(mode="json")
    ordered = {
        key: value
        for key, value in sorted(dumped.items(), key=lambda item: rank.get(item[0], unknown))
        if value is not None
    }
    return _to_js_json(ordered, indent="  ")


def _to_js_json(value: Any, indent: str = "", prefix: str = "") -> str:
    # json.dumps prints 1e-07 where JavaScript prints 1e-7.
    if isinstance(value, float):
        return js_number_to_string(value)
    if not isinstance(value, (dict, list)) or not value:
        return json.dumps(value, ensure_ascii=False)
    inner = prefix + indent
    if isinstance(value, dict):
        colon = ": " if indent else ":"
        items = [
            json.dumps(key, ensure_ascii=False) + colon + _to_js_json(item, indent, inner)
            for key, item in value.items()
        ]
        start, end = "{", "}"
    else:
        items = [_to_js_json(item, indent, inner) for item in value]
        start, end = "[", "]"
    if not indent:
        return start + ",".join(items) + end
    return f"{start}\n{inner}" + f",\n{inner}".join(items) + f"\n{prefix}{end}"


def _stringify_cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return _to_js_json(value)


def format_rows(
    rows: list[dict[str, Any]],
    *,
    limit: int | None = None,
) -> str:
    if not rows:
        return "(no rows)"

    effective_limit = DEFAULT_SHOWN_ROW_LIMIT if limit is None else limit
    shown_rows = rows[:effective_limit] if effective_limit >= 0 else rows

    seen: list[str] = []
    seen_set: set[str] = set()
    for row in rows:
        for key in row:
            if key not in seen_set:
                seen.append(key)
                seen_set.add(key)
    columns = seen

    stringified = [[_stringify_cell(row.get(col)) for col in columns] for row in shown_rows]

    widths = [
        max((len(stringified[r][c]) for r in range(len(stringified))), default=0)
        for c in range(len(columns))
    ]
    for c, col in enumerate(columns):
        widths[c] = max(widths[c], len(col))

    header_line = " │ ".join(col.ljust(widths[i]) for i, col in enumerate(columns))
    separator_line = "─┼─".join("─" * w for w in widths)
    body_lines = [
        " │ ".join(cell.ljust(widths[i]) for i, cell in enumerate(row))
        for row in stringified
    ]

    plural = "" if len(rows) == 1 else "s"
    suffix = f", showing {len(shown_rows)}" if len(shown_rows) < len(rows) else ""
    summary = f"({len(rows)} row{plural}{suffix})"

    return "\n".join([header_line, separator_line, *body_lines, "", summary])


def run(
    sql: Annotated[
        list[str] | None,
        typer.Argument(
            help='SQL string (quote it, e.g. `chkit query "SELECT 1"`).',
        ),
    ] = None,
    config_path: Annotated[
        Path | None,
        typer.Option("--config", "-c", help="Path to clickhouse.config.py."),
    ] = None,
    output_json: Annotated[
        bool, typer.Option("--json", help="Emit the ClickHouseJsonQueryResult envelope.")
    ] = False,
) -> None:
    if sql is None or len(sql) == 0 or not js_trim(sql[0]):
        msg = (
            'query requires a SQL string as the first positional argument '
            '(e.g. `chkit query "SELECT 1"`)'
        )
        raise QueryArgumentError(msg)
    if len(sql) > 1:
        msg = (
            "query accepts a single SQL string. Wrap it in quotes if it contains spaces."
        )
        raise QueryArgumentError(msg)

    config = load_config(config_path, ChxConfigEnv(command="query"))
    executor = resolve_plugin_executor(
        load_plugin_runtime([p for p in config.plugins if isinstance(p, ChxPlugin)]),
        config,
        command="query",
        config_path=loaded_config_path(config_path),
        json_mode=output_json,
        flags=passed_flags(
            {
                "--config": str(config_path) if config_path is not None else None,
                "--json": output_json,
            }
        ),
    )
    if executor is None and config.clickhouse is None:
        msg = "clickhouse config is required for query"
        exit_no_target("query", msg, json_mode=output_json)

    statement = sql[0]
    try:
        with open_client(executor, config.clickhouse) as client:
            # query_json keeps every digit of 64-bit and wider integers and Decimals.
            payload = client.query_json(statement)
            typer.echo(format_query_json(payload) if output_json else format_rows(payload.data))
    except typer.BadParameter:
        raise
    except Exception as error:
        cleaned = clean_query_error(error)
        message = clickhouse_error_message(cleaned)
        if output_json:
            emit_json_error("query", {"code": json_error_code(cleaned), "message": message})
        typer.secho(message, fg=typer.colors.RED, err=True)
        raise typer.Exit(code=1) from cleaned
