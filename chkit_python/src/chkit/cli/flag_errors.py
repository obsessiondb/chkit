from __future__ import annotations

from collections.abc import Callable
from typing import NoReturn

import typer

from chkit.cli.json_output import emit_json, emit_json_error


def report_usage_error(
    command: str,
    message: str,
    *,
    json_mode: bool,
    code: str = "usage",
    on_text: Callable[[], None] | None = None,
) -> NoReturn:
    typer.echo(message, err=True)
    if json_mode:
        emit_json_error(command, {"code": code, "message": message})
    elif on_text is not None:
        on_text()
    raise typer.Exit(code=1)


def report_flag_error(
    command: str, message: str, *, json_mode: bool, global_flag: bool = False
) -> NoReturn:
    if command == "plugin" and json_mode and not global_flag:
        emit_json("plugin", {"ok": False, "error": message})
        raise typer.Exit(code=1)
    report_usage_error(command, message, json_mode=json_mode)
