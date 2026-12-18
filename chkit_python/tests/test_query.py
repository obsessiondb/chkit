"""Tests for `chkit query` formatters + error cleaner + CLI rejection paths."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
from clickhouse_connect.driver.exceptions import DatabaseError  # type: ignore[import-untyped]
from typer.main import get_command
from typer.testing import CliRunner

from chkit.cli.commands.query import (
    EXPECTED_TOKEN_CAP,
    clean_query_error,
    format_query_json,
    format_rows,
)
from chkit.cli.main import _looks_like_flag, _query_sql_behind_terminator, app
from chkit.clickhouse.client import ClickHouseColumnMeta, ClickHouseJsonQueryResult

CONFIG_TEMPLATE = """
from chkit import define_config

config = define_config(
    {
        "schema": "./schema.py",
        "outDir": "./chkit",
        "migrationsDir": "./chkit/migrations",
        "metaDir": "./chkit/meta",
        "clickhouse": {
            "url": "http://localhost:8123",
            "username": "default",
            "password": "",
            "database": "default",
        },
    }
)
"""

# CI forces rich to colour usage errors.
ANSI_STYLE = re.compile(r"\x1b\[[0-9;]*m")

CONFIG_NO_CLICKHOUSE = """
from chkit import define_config

config = define_config(
    {
        "schema": "./schema.py",
        "outDir": "./chkit",
        "migrationsDir": "./chkit/migrations",
        "metaDir": "./chkit/meta",
    }
)
"""


@pytest.fixture
def runner() -> CliRunner:
    return CliRunner()


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "clickhouse.config.py").write_text(CONFIG_TEMPLATE, encoding="utf-8")
    return tmp_path


# ---------- clean_query_error ----------


def test_clean_error_strips_format_json_clause() -> None:
    original = RuntimeError("Syntax error near foo FORMAT JSON, expected term")
    cleaned = clean_query_error(original)
    assert "FORMAT JSON" not in str(cleaned)
    assert "Syntax error near foo" in str(cleaned)


def test_clean_error_strips_format_json_each_row() -> None:
    original = RuntimeError("X FORMAT JSONEachRow Y")
    cleaned = clean_query_error(original)
    assert "JSONEachRow" not in str(cleaned)


def test_clean_error_strips_format_json_case_insensitive() -> None:
    original = RuntimeError("Bad X format json end")
    cleaned = clean_query_error(original)
    assert "format json" not in str(cleaned).lower()


def test_clean_error_returns_original_when_nothing_to_strip() -> None:
    original = RuntimeError("Plain connection failure")
    cleaned = clean_query_error(original)
    assert cleaned is original


def test_clean_error_truncates_long_expected_one_of() -> None:
    tokens = ", ".join(f"tok{i}" for i in range(15))
    original = RuntimeError(f"Bad: Expected one of: {tokens}.")
    cleaned = clean_query_error(original)
    msg = str(cleaned)
    assert "tok0" in msg
    assert f"tok{EXPECTED_TOKEN_CAP - 1}" in msg
    assert f"tok{EXPECTED_TOKEN_CAP}" not in msg
    assert "more" in msg


def test_clean_error_preserves_short_expected_one_of() -> None:
    original = RuntimeError("Bad: Expected one of: a, b, c.")
    cleaned = clean_query_error(original)
    assert "a, b, c" in str(cleaned)
    assert "more" not in str(cleaned)


def test_clean_error_cleans_the_clickhouse_message_as_ts() -> None:
    # TS cleans ClickHouseError.message and returns a plain Error, so --json
    # reports the code "error".
    original = DatabaseError(
        "Received ClickHouse exception, code: 62, server response: Code: 62. "
        "DB::Exception: Syntax error: failed at position 10 (end of query) "
        "(line 1, col 10): SELECT 1 + FORMAT JSON. Expected one of: a, b. "
        "(SYNTAX_ERROR) (for url http://localhost:8123)"
    )
    cleaned = clean_query_error(original)
    assert type(cleaned) is RuntimeError
    assert str(cleaned) == (
        "Syntax error: failed at position 10 (end of query) (line 1, col 10): "
        "SELECT 1 +. Expected one of: a, b."
    )


def test_clean_error_passes_through_non_exception() -> None:
    sentinel: BaseException = SystemExit(0)
    assert clean_query_error(sentinel) is sentinel


# ---------- format_rows ----------


def test_format_rows_empty_returns_no_rows() -> None:
    assert format_rows([]) == "(no rows)"


def test_format_rows_aligned_header_and_row_count() -> None:
    rows: list[dict[str, object]] = [{"id": 1, "name": "alice"}]
    out = format_rows(rows)
    assert "id" in out
    assert "name" in out
    assert "alice" in out
    assert "(1 row)" in out


def test_format_rows_plural() -> None:
    rows = [{"id": 1}, {"id": 2}]
    out = format_rows(rows)
    assert "(2 rows)" in out


def test_format_rows_truncates_above_limit() -> None:
    rows = [{"id": i} for i in range(30)]
    out = format_rows(rows)
    assert "(30 rows, showing 25)" in out


def test_format_rows_respects_explicit_limit() -> None:
    rows = [{"id": i} for i in range(10)]
    out = format_rows(rows, limit=3)
    assert "(10 rows, showing 3)" in out


def test_format_rows_handles_missing_keys_across_rows() -> None:
    rows: list[dict[str, object]] = [
        {"id": 1, "name": "alice"},
        {"id": 2},
    ]
    out = format_rows(rows)
    assert "alice" in out
    # The row missing "name" should have an empty cell where "name" was.
    lines = out.splitlines()
    body = lines[3]  # header, separator, row1, row2, '', summary
    assert body.startswith("2")


def test_format_rows_serializes_complex_cells_as_json() -> None:
    rows: list[dict[str, object]] = [{"data": {"nested": True}}]
    out = format_rows(rows)
    # Compact, as JSON.stringify in TS.
    assert '{"nested":true}' in out


def test_format_rows_prints_cells_as_ts_does() -> None:
    # The table prints the --json values: strings as they are (exact digits,
    # no quotes), anything else as compact JSON (#381).
    rows: list[dict[str, object]] = [
        {"d": "12345678901234567890.123456789", "b": True, "n": 7, "a": ["18446744073709551615", 1]}
    ]
    body = format_rows(rows).splitlines()[2]
    assert [cell.strip() for cell in body.split("│")] == [
        "12345678901234567890.123456789",
        "true",
        "7",
        '["18446744073709551615",1]',
    ]


def test_format_rows_prints_floats_as_ts_does() -> None:
    # String(n) / JSON.stringify of a JS number, not Python's repr (#411).
    floats = [1e-7, 1.5e-7, 1e-6, 0.000001234, 1e-5, 1e16, 1e20, 1e21, 1.5e21]
    floats += [1.7976931348623157e308, 5e-324, -0.0, 0.1, 123456.789, 2.0**53 + 1]
    rows: list[dict[str, object]] = [
        {**{f"c{i}": value for i, value in enumerate(floats)}, "a": [1e-7, 0.1], "m": {"x": 1e-5}}
    ]
    body = format_rows(rows).splitlines()[2]
    assert [cell.strip() for cell in body.split("│")] == [
        "1e-7",
        "1.5e-7",
        "0.000001",
        "0.000001234",
        "0.00001",
        "10000000000000000",
        "100000000000000000000",
        "1e+21",
        "1.5e+21",
        "1.7976931348623157e+308",
        "5e-324",
        "0",
        "0.1",
        "123456.789",
        "9007199254740992",
        "[1e-7,0.1]",
        '{"x":0.00001}',
    ]


def test_format_rows_handles_none_as_empty() -> None:
    rows: list[dict[str, object]] = [{"id": 1, "name": None}]
    out = format_rows(rows)
    # The "None" should NOT be in the body — empty string instead.
    lines = out.splitlines()
    body = lines[2]
    assert "None" not in body


# ---------- format_query_json ----------


def test_format_query_json_returns_indented_envelope() -> None:
    payload = ClickHouseJsonQueryResult(
        data=[{"id": 1}],
        meta=[ClickHouseColumnMeta(name="id", type="UInt64")],
        rows=1,
        statistics=None,
        query_id="abc-123",
    )
    out = format_query_json(payload)
    decoded = json.loads(out)
    assert decoded["data"] == [{"id": 1}]
    assert decoded["meta"] == [{"name": "id", "type": "UInt64"}]
    assert decoded["rows"] == 1
    assert decoded["query_id"] == "abc-123"


def test_format_query_json_orders_keys_as_ts() -> None:
    payload = ClickHouseJsonQueryResult.model_validate(
        {
            "data": [{"id": 1}],
            "meta": [{"name": "id", "type": "UInt64"}],
            "totals": {"id": 1},
            "rows": 1,
            "rows_before_limit_at_least": 3,
            "statistics": {"elapsed": 0.1},
            "query_id": "abc-123",
        }
    )

    assert list(json.loads(format_query_json(payload))) == [
        "data",
        "meta",
        "totals",
        "rows",
        "rows_before_limit_at_least",
        "statistics",
        "query_id",
    ]


def test_format_query_json_prints_floats_as_ts_does() -> None:
    # JSON.stringify(payload, null, 2): floats as JS numbers (#411).
    payload = ClickHouseJsonQueryResult.model_validate(
        {
            "data": [{"a": [1e-7, 0.1], "m": {"x": 1e-5}, "e": [], "o": {}}],
            "meta": [],
            "rows": 1,
            "statistics": {"elapsed": 5e-05},
        }
    )

    assert format_query_json(payload) == "\n".join(
        [
            "{",
            '  "data": [',
            "    {",
            '      "a": [',
            "        1e-7,",
            "        0.1",
            "      ],",
            '      "m": {',
            '        "x": 0.00001',
            "      },",
            '      "e": [],',
            '      "o": {}',
            "    }",
            "  ],",
            '  "meta": [],',
            '  "rows": 1,',
            '  "statistics": {',
            '    "elapsed": 0.00005',
            "  }",
            "}",
        ]
    )


# ---------- CLI: rejection paths (no DB needed) ----------


def test_cli_rejects_missing_sql(runner: CliRunner, project: Path) -> None:
    result = runner.invoke(app, ["query"])
    assert result.exit_code != 0
    assert "SQL string as the first positional argument" in result.output


def test_cli_rejects_empty_sql(runner: CliRunner, project: Path) -> None:
    result = runner.invoke(app, ["query", "   "])
    assert result.exit_code != 0
    assert "SQL string" in result.output


def test_cli_rejects_multiple_positional_args(
    runner: CliRunner, project: Path
) -> None:
    result = runner.invoke(app, ["query", "SELECT", "1"])
    assert result.exit_code != 0
    assert "Wrap it in quotes" in result.output


def test_cli_rejects_missing_clickhouse_config(
    runner: CliRunner, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "clickhouse.config.py").write_text(
        CONFIG_NO_CLICKHOUSE, encoding="utf-8"
    )
    result = runner.invoke(app, ["query", "SELECT 1"])
    assert result.exit_code != 0
    assert "clickhouse config is required for query" in result.output


@pytest.mark.parametrize(
    ("args", "flag"),
    [
        (["-x"], "-x"),
        (["-x", "SELECT 1"], "-x"),
        (["SELECT 1", "-x"], "-x"),
        (["--bogus", "SELECT 1"], "--bogus"),
        (["SELECT 1", "--bogus=1"], "--bogus"),
        (["-1"], "-1"),
    ],
)
def test_cli_rejects_an_unknown_flag_instead_of_reading_it_as_sql(
    runner: CliRunner, project: Path, args: list[str], flag: str
) -> None:
    # #584: as TS, an unknown flag is a usage error, not SQL; reported as TS does (#563).
    result = runner.invoke(app, ["query", *args])
    assert result.exit_code == 1, result.output
    assert f"Unknown flag: {flag}" in ANSI_STYLE.sub("", result.output)


@pytest.mark.parametrize(
    "args",
    [
        ["-- note\nSELECT a = 1"],
        ["--note\nSELECT 1", "--json"],
        ["--json", "-- note\nSELECT 1"],
        ["--====\nSELECT 1"],
        ["--tag=a b\nSELECT 1"],
        ["-"],
        ["--", "-1"],
    ],
)
def test_cli_reads_sql_that_starts_with_a_dash_as_sql(
    runner: CliRunner,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    args: list[str],
) -> None:
    # #584: as TS, SQL that starts with a line comment is SQL, so the command
    # gets past argument parsing to the missing target.
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))
    (tmp_path / "clickhouse.config.py").write_text(
        CONFIG_NO_CLICKHOUSE, encoding="utf-8"
    )
    result = runner.invoke(app, ["query", *args])
    assert result.exit_code == 1, result.output
    assert "clickhouse config is required for query" in result.output


def test_query_sql_goes_behind_the_terminator_and_option_values_stay() -> None:
    params = get_command(app).commands["query"].params  # type: ignore[attr-defined]
    assert _query_sql_behind_terminator(
        ["-- c\nSELECT 1", "--config", "-- not sql", "-x", "SELECT 2", "--", "-1"],
        params,
    ) == ["--config", "-- not sql", "-x", "--", "-- c\nSELECT 1", "SELECT 2", "-1"]
    assert _query_sql_behind_terminator(["--json", "-c=x"], params) == [
        "--json",
        "-c=x",
    ]
    # A declared option's attached value may hold spaces.
    assert _query_sql_behind_terminator(
        ["-c/my dir/c.py", "--config=/my dir/c.py", "SELECT 1"], params
    ) == ["-c/my dir/c.py", "--config=/my dir/c.py", "--", "SELECT 1"]


@pytest.mark.parametrize(
    ("token", "is_flag"),
    [
        ("-x", True),
        ("--bogus=a b", True),
        ("-\x1cx", True),  # not whitespace in JavaScript
        ("-- note", False),
        ("--tag=x\nSELECT 1", False),
        ("-\u00a0x", False),
        ("-\ufeffx", False),
        ("-", False),
    ],
)
def test_looks_like_flag_matches_ts(token: str, is_flag: bool) -> None:
    assert _looks_like_flag(token) is is_flag


def test_cli_reads_an_attached_config_path_with_spaces(
    runner: CliRunner, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config_dir = tmp_path / "my project"
    config_dir.mkdir()
    (config_dir / "clickhouse.config.py").write_text(CONFIG_NO_CLICKHOUSE, encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))
    result = runner.invoke(
        app, ["query", f"-c{config_dir / 'clickhouse.config.py'}", "SELECT 1"]
    )
    assert result.exit_code == 1, result.output
    assert "clickhouse config is required for query" in result.output
