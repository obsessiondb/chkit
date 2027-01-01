from __future__ import annotations

from collections.abc import Callable
from typing import Any


def wrap_plugin_run(
    *,
    command: str,
    label: str,
    json_mode: bool,
    print_: Callable[[Any], None],
    fn: Callable[[], int | None],
    config_error_class: type[Exception] | None = None,
) -> int | None:
    try:
        return fn()
    except Exception as error:
        message = str(error)
        if json_mode:
            print_({"ok": False, "command": command, "error": message})
        else:
            print_(f"{label} failed: {message}")
        if config_error_class is not None and isinstance(error, config_error_class):
            return 2
        return 1
