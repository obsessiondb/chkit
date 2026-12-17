"""``--json`` error envelopes carry the raised error's stable ``code`` (#312).

Like ``toJsonError`` in the TS CLI, any error with a string ``code``
attribute (``MigrateError``, ...) reports that code;
every other error reports ``"error"``.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from clickhouse_connect.driver.exceptions import DatabaseError  # type: ignore[import-untyped]
from typer.testing import CliRunner

from chkit.cli.commands import migrate, snapshot
from chkit.cli.json_output import json_error_code
from chkit.cli.main import app


class _CodedError(RuntimeError):
    def __init__(self, message: str, *, code: str) -> None:
        super().__init__(message)
        self.code = code


class _IntCodeError(RuntimeError):
    def __init__(self) -> None:
        super().__init__("int code")
        self.code = 7


def test_json_error_code_uses_a_string_code_attribute() -> None:
    error = _CodedError("gone", code="plan_not_found")
    assert json_error_code(error) == "plan_not_found"


def test_json_error_code_falls_back_to_error() -> None:
    assert json_error_code(RuntimeError("boom")) == "error"
    assert json_error_code(_IntCodeError()) == "error"


def test_json_error_code_reports_the_clickhouse_exception_code() -> None:
    # clickhouse-connect's message for an HTTP error carrying the
    # X-ClickHouse-Exception-Code header (TS reports ClickHouseError.code).
    error = DatabaseError(
        "Received ClickHouse exception, code: 60, server response: Code: 60. "
        "DB::Exception: Unknown table expression identifier 'nope'. (UNKNOWN_TABLE) "
        "(for url http://localhost:8123)"
    )
    assert json_error_code(error) == "60"
    assert json_error_code(DatabaseError("Connection refused")) == "error"


def test_json_error_code_keeps_error_for_authentication_failures() -> None:
    # TS rethrows an authentication failure as a plain error without a code.
    error = DatabaseError(
        "Received ClickHouse exception, code: 194, server response: Code: 194. "
        "DB::Exception: default: Authentication failed (REQUIRED_PASSWORD)"
    )
    assert json_error_code(error) == "error"


def _raise_coded(*_args: Any, **_kwargs: Any) -> Any:
    raise _CodedError("plan abc was not found", code="plan_not_found")


@pytest.mark.parametrize("command", ["migrate", "snapshot"])
def test_cli_json_envelope_carries_the_code_of_the_error(
    command: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    module = migrate if command == "migrate" else snapshot
    monkeypatch.setattr(module, "load_config", _raise_coded)
    args = [command, "rebuild", "--json"] if command == "snapshot" else [command, "--json"]

    result = CliRunner().invoke(app, args)

    assert result.exit_code == 1
    envelope = json.loads(result.stdout)
    assert envelope["ok"] is False
    assert envelope["command"] == command
    assert envelope["error"] == {"code": "plan_not_found", "message": "plan abc was not found"}


def test_cli_json_envelope_keeps_error_for_errors_without_a_code(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)

    def _boom(*_args: Any, **_kwargs: Any) -> Any:
        msg = "boom"
        raise RuntimeError(msg)

    monkeypatch.setattr(migrate, "load_config", _boom)

    result = CliRunner().invoke(app, ["migrate", "--json"])

    assert result.exit_code == 1
    assert json.loads(result.stdout)["error"] == {"code": "error", "message": "boom"}
