from __future__ import annotations

from dataclasses import dataclass

import typer

from chkit.cli.console_leftovers import console_leftover_target
from chkit.cli.plugin_runtime import PluginRuntime
from chkit.plugins import ChxOnCompleteContext, ChxOnInitContext


@dataclass(frozen=True, slots=True)
class _Started:
    runtime: PluginRuntime
    command: str
    is_interactive: bool
    json_mode: bool


_started: _Started | None = None
_console_leftovers_warned = False


def reset() -> None:
    global _started, _console_leftovers_warned  # noqa: PLW0603 - one CLI command at a time
    _started = None
    _console_leftovers_warned = False


def set_console_leftovers_warned(*, warned: bool) -> None:
    global _console_leftovers_warned  # noqa: PLW0603 - one CLI command at a time
    _console_leftovers_warned = warned


def run_on_init(runtime: PluginRuntime, context: ChxOnInitContext) -> None:
    global _started  # noqa: PLW0603 - one CLI command at a time
    if _console_leftovers_warned:
        clickhouse = context.config.clickhouse
        target = console_leftover_target(
            clickhouse.url if clickhouse is not None else None,
            [entry.plugin.manifest.name for entry in runtime.plugins],
        )
        if target is not None:
            typer.echo(target, err=True)
    runtime.run_on_init(context)
    _started = _Started(
        runtime=runtime,
        command=context.command,
        is_interactive=context.is_interactive,
        json_mode=context.json_mode,
    )


def run_on_complete(exit_code: int) -> None:
    global _started
    started, _started = _started, None
    if started is None:
        return
    started.runtime.run_on_complete(
        ChxOnCompleteContext(
            command=started.command,
            is_interactive=started.is_interactive,
            json_mode=started.json_mode,
            exit_code=exit_code,
            options={},
        )
    )
