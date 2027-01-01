from __future__ import annotations

import json
import sys
from typing import Any, Literal, TypedDict

from chkit.clickhouse.client import clickhouse_error_code

JSON_CONTRACT_VERSION = 1

Command = Literal[
    "generate",
    "migrate",
    "status",
    "drift",
    "check",
    "snapshot",
    "plugin",
    "query",
    "pull",
]


_emitted = False


def has_emitted_json() -> bool:
    return _emitted


def _reset_for_testing() -> None:
    global _emitted  # noqa: PLW0603
    _emitted = False


def print_output(value: Any, *, json_mode: bool) -> None:
    global _emitted  # noqa: PLW0603
    if json_mode:
        _emitted = True
        payload: Any = (
            {"schemaVersion": JSON_CONTRACT_VERSION, "message": value}
            if isinstance(value, str)
            else value
        )
        print(json.dumps(payload, indent=2, default=str), file=sys.stdout)
        return
    if isinstance(value, str):
        print(value, file=sys.stdout)


def emit_json(command: Command, payload: dict[str, Any]) -> None:
    wrapped = {"command": command, "schemaVersion": JSON_CONTRACT_VERSION, **payload}
    print_output(wrapped, json_mode=True)


class JsonError(TypedDict, total=False):
    code: str
    message: str
    hint: str


class JsonErrorEnvelope(TypedDict):
    command: str
    schemaVersion: int
    ok: Literal[False]
    error: JsonError


def json_error_code(error: BaseException) -> str:
    code = getattr(error, "code", None)
    if isinstance(code, str):
        return code
    return clickhouse_error_code(error) or "error"


def build_json_error_envelope(command: str, error: JsonError) -> JsonErrorEnvelope:
    return JsonErrorEnvelope(
        command=command,
        schemaVersion=JSON_CONTRACT_VERSION,
        ok=False,
        error=error,
    )


def emit_json_error(command: str, error: JsonError) -> None:
    global _emitted  # noqa: PLW0603
    _emitted = True
    envelope = build_json_error_envelope(command, error)
    print(json.dumps(envelope, indent=2, default=str), file=sys.stdout)
