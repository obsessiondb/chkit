from __future__ import annotations

import os
import sys
from collections.abc import Sequence

from chkit.cli.safety_markers import DestructiveOperationMarker
from chkit.core.sql_lexer import js_trim


def is_background_or_ci() -> bool:
    if os.environ.get("CI") in {"1", "true"}:
        return True
    stdin_tty = getattr(sys.stdin, "isatty", lambda: False)()
    stdout_tty = getattr(sys.stdout, "isatty", lambda: False)()
    return not stdin_tty or not stdout_tty


def _prompt_yes(message: str) -> bool:
    print()
    print('Type "yes" to continue. Any other input cancels.')
    try:
        response = input(message)
    except EOFError:
        return False
    return js_trim(response).lower() == "yes"


def confirm_apply() -> bool:
    return _prompt_yes("Apply pending migrations now? [no/yes]: ")


def confirm_abandon(migration: str) -> bool:
    return _prompt_yes(
        f"Abandon the in-progress state of {migration} now? [no/yes]: "
    )


def print_destructive_operation_details(
    markers: Sequence[DestructiveOperationMarker],
) -> None:
    print("Destructive operations detected:")
    for index, marker in enumerate(markers, start=1):
        print(f"{index}. {marker.migration}")
        print(f"   operation: {marker.type}")
        print(f"   key: {marker.key}")
        print(f"   warning: {marker.warning_code}")
        print(f"   reason: {marker.reason}")
        print(f"   impact: {marker.impact}")
        print(f"   recommendation: {marker.recommendation}")


def confirm_destructive_execution(
    markers: Sequence[DestructiveOperationMarker],
) -> bool:
    print_destructive_operation_details(markers)
    return _prompt_yes("Apply destructive operations? [no/yes]: ")
