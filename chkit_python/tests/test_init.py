"""Tests for `chkit init` — scaffolding."""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from typer.testing import CliRunner

from chkit.cli.commands import init
from chkit.cli.commands.init import DEFAULT_CONFIG_FILE
from chkit.cli.main import app


@pytest.fixture
def runner() -> CliRunner:
    return CliRunner()


@pytest.fixture
def isolated_cwd(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.chdir(tmp_path)
    return tmp_path


# ---------- scaffolding ----------


def test_writes_config_and_schema_when_missing(
    runner: CliRunner, isolated_cwd: Path
) -> None:
    result = runner.invoke(app, ["init", "--yes"])
    assert result.exit_code == 0
    assert (isolated_cwd / DEFAULT_CONFIG_FILE).exists()
    assert (isolated_cwd / "src" / "db" / "schema" / "example.py").exists()
    assert "Created clickhouse.config.py" in result.stdout
    assert "example.py" in result.stdout


def test_does_not_overwrite_existing_files(
    runner: CliRunner, isolated_cwd: Path
) -> None:
    config_path = isolated_cwd / DEFAULT_CONFIG_FILE
    config_path.write_text("# user-customized\n", encoding="utf-8")
    schema_path = isolated_cwd / "src" / "db" / "schema" / "example.py"
    schema_path.parent.mkdir(parents=True)
    schema_path.write_text("# custom\n", encoding="utf-8")

    result = runner.invoke(app, ["init", "--yes"])
    assert result.exit_code == 0
    assert config_path.read_text(encoding="utf-8") == "# user-customized\n"
    assert schema_path.read_text(encoding="utf-8") == "# custom\n"
    # Nothing "Created" line should appear; nothing was scaffolded.
    assert "Created" not in result.stdout
    # And no next-steps either (because nothing was written).
    assert "Next steps" not in result.stdout


# ---------- --yes flag ----------


def test_yes_short_form_works(runner: CliRunner, isolated_cwd: Path) -> None:
    result = runner.invoke(app, ["init", "-y"])
    assert result.exit_code == 0
    assert (isolated_cwd / DEFAULT_CONFIG_FILE).exists()


def test_yes_changes_nothing(
    runner: CliRunner, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    outputs: list[str] = []
    for name, args in (("plain", ["init"]), ("yes", ["init", "--yes"])):
        (tmp_path / name).mkdir()
        monkeypatch.chdir(tmp_path / name)
        result = runner.invoke(app, args)
        assert result.exit_code == 0, result.output
        assert result.stderr == ""
        outputs.append(result.stdout)
    assert outputs[0] == outputs[1]
    assert outputs[0].startswith("Created clickhouse.config.py\nCreated src/db/schema/example.py\n")
    assert "Next steps:" in outputs[0]
    assert "ObsessionDB" not in outputs[0]
    assert (tmp_path / "plain" / DEFAULT_CONFIG_FILE).read_text(encoding="utf-8") == (
        tmp_path / "yes" / DEFAULT_CONFIG_FILE
    ).read_text(encoding="utf-8")


def _usage_message(output: str) -> str:
    """The usage error's text, without click's colors, box drawing and line wrapping."""
    plain = re.sub(r"\x1b\[[0-9;]*m", "", output)
    return " ".join(re.sub(r"[│╭╮╰╯─]", " ", plain).split())


# TS prints the same messages (packages/cli/src/test/short-flags.e2e.test.ts, #569).
@pytest.mark.parametrize(
    ("args", "message"),
    [
        (["--connect", "claim"], "Unknown flag: --connect"),
        (["--connect=claim", "--yes"], "Unknown flag: --connect"),
        (["--email", "a@b.c", "-y"], "Unknown flag: --email"),
        (["--code", "123456"], "Unknown flag: --code"),
        (["--org-name", "acme"], "Unknown flag: --org-name"),
        (["--bogus"], "Unknown flag: --bogus"),
        (["foo", "--connect", "bogus"], "Unknown flag: --connect"),
        (["foo", "--yes"], "Got unexpected extra argument(s) (foo)"),
        (["--yes", "foo", "bar"], "Got unexpected extra argument(s) (foo bar)"),
        (["-", "--yes"], "Got unexpected extra argument(s) (-)"),
    ],
)
def test_rejects_removed_flags_and_extra_arguments_before_writing(
    runner: CliRunner, isolated_cwd: Path, args: list[str], message: str
) -> None:
    result = runner.invoke(app, ["init", *args])
    assert result.exit_code == 1
    assert result.stdout == ""
    assert _usage_message(result.stderr) == message
    assert not (isolated_cwd / DEFAULT_CONFIG_FILE).exists()
    assert not (isolated_cwd / "src").exists()


def test_default_config_file_name() -> None:
    # Sanity: keep the Python default filename in lockstep with the TS one,
    # adjusted for language (.py vs .ts).
    assert DEFAULT_CONFIG_FILE == "clickhouse.config.py"


def test_init_module_does_not_use_typer_context_truthiness() -> None:
    """Regression: earlier port had `bool(typer.Context)` which is always True.
    The current `run()` should not import or call typer.Context at all.
    """
    src = Path(init.__file__).read_text(encoding="utf-8")
    assert "typer.Context" not in src
