from __future__ import annotations

import json
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import pytest
from typer.testing import CliRunner

from chkit.cli.console_leftovers import console_leftover_target
from chkit.cli.json_output import _reset_for_testing
from chkit.cli.main import app
from chkit.clickhouse import ClickHouseClient
from chkit.core import ChxResolvedClickHouseConfig

from .e2e_testkit import create_journal_table_name, quote_ident, resolve_live_env

WARNING = (
    "Warning: chkit no longer uses the ObsessionDB console (shutdown date: 1 January 2027). "
    "It ignores the saved login and service selection below and runs SQL through the "
    "clickhouse block of your config. Delete these files to remove this warning:"
)
NO_PLUGIN = (
    "Your config does not list the obsessiondb() plugin. Add it to plugins to keep the "
    "ObsessionDB schema rules."
)
LOCAL_DEPRECATION = (
    "Deprecated: backfills always run locally, so --local does nothing. "
    "The next release removes it.\n"
)
PLAN_ID = "0123456789abcdef"


@dataclass(frozen=True)
class Project:
    root: Path
    config_path: Path
    user_dir: Path


@pytest.fixture(autouse=True)
def _fresh_emit_flag() -> Iterator[None]:
    _reset_for_testing()
    yield
    _reset_for_testing()


@pytest.fixture
def journal_table(monkeypatch: pytest.MonkeyPatch) -> Iterator[str]:
    env = resolve_live_env()
    name = create_journal_table_name("console_leftovers_py")
    monkeypatch.setenv("CHKIT_JOURNAL_TABLE", name)
    yield name
    with ClickHouseClient.connect(
        ChxResolvedClickHouseConfig(
            url=env.clickhouse_url,
            username=env.clickhouse_user,
            password=env.clickhouse_password,
            database=env.clickhouse_database,
            secure=env.clickhouse_url.startswith("https:"),
        )
    ) as client:
        client.execute(
            f"DROP TABLE IF EXISTS {quote_ident(env.clickhouse_database)}.{quote_ident(name)} SYNC"
        )


def _create_project(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    clickhouse: bool,
    plugins: bool | Literal["backfill"] = False,
) -> Project:
    root = tmp_path / "project"
    xdg = tmp_path / "xdg"
    user_dir = xdg / "chkit"
    root.mkdir()
    user_dir.mkdir(parents=True)
    lines = ["from chkit import define_config"]
    entries = ['    "schema": "./schema.py",', '    "outDir": "./chkit",']
    if plugins == "backfill":
        lines.append("from chkit_plugin_backfill import backfill")
        entries.append('    "plugins": [backfill()],')
    elif plugins:
        lines += [
            "from chkit_plugin_backfill import backfill",
            "from chkit_plugin_obsessiondb import obsessiondb",
        ]
        entries.append('    "plugins": [backfill(), obsessiondb()],')
    if clickhouse:
        env = resolve_live_env()
        entries.append(
            '    "clickhouse": '
            + json.dumps(
                {
                    "url": env.clickhouse_url,
                    "username": env.clickhouse_user,
                    "password": env.clickhouse_password,
                    "database": env.clickhouse_database,
                }
            )
            + ","
        )
    config_path = root / "clickhouse.config.py"
    config_path.write_text(
        "\n".join([*lines, "", "config = define_config({", *entries, "})", ""]), encoding="utf-8"
    )
    (root / "schema.py").write_text("", encoding="utf-8")
    monkeypatch.setenv("XDG_CONFIG_HOME", str(xdg))
    monkeypatch.chdir(root)
    return Project(root=root, config_path=config_path, user_dir=user_dir)


def _target() -> str:
    url = urlsplit(resolve_live_env().clickhouse_url)
    default_port = 443 if url.scheme == "https" else 80
    port = "" if url.port in (None, default_port) else f":{url.port}"
    host = f"[{url.hostname}]" if ":" in (url.hostname or "") else url.hostname
    return f"With this config, SQL goes to {url.scheme}://{host}{port}."


def _save_login(project: Project) -> Path:
    path = project.user_dir / "credentials.json"
    path.write_text(json.dumps({"access_token": "tok"}), encoding="utf-8")
    return path


def _save_selection(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "obsessiondb.json"
    path.write_text(json.dumps({"service_slug": "prod", "service_name": "prod"}), encoding="utf-8")
    return path


def _run(*args: str) -> tuple[int, str, str]:
    _reset_for_testing()
    result = CliRunner().invoke(app, list(args))
    return result.exit_code, result.stdout, result.stderr


@pytest.mark.usefixtures("journal_table")
def test_status_runs_against_the_clickhouse_block_and_warns_about_a_saved_login_and_selection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=True)
    login = _save_login(project)
    user_selection = _save_selection(project.user_dir)
    project_selection = _save_selection(project.root / ".chkit")

    exit_code, stdout, stderr = _run("status", "--config", str(project.config_path), "--json")

    assert stderr == (
        f"{WARNING}\n  {login}\n  {user_selection}\n  {project_selection}\n"
        f"{_target()}\n{NO_PLUGIN}\n"
    )
    assert exit_code == 0
    payload = json.loads(stdout)
    assert (payload["command"], payload["total"], payload["applied"]) == ("status", 0, 0)


@pytest.mark.usefixtures("journal_table")
def test_a_saved_login_alone_warns(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=True)
    login = _save_login(project)

    exit_code, stdout, stderr = _run("status", "--json")

    assert stderr == f"{WARNING}\n  {login}\n{_target()}\n{NO_PLUGIN}\n"
    assert exit_code == 0
    assert json.loads(stdout)["command"] == "status"


@pytest.mark.usefixtures("journal_table")
def test_a_committed_service_selection_alone_warns_too(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=True)
    project_selection = _save_selection(project.root / ".chkit")

    exit_code, stdout, stderr = _run("status", "--config", str(project.config_path), "--json")

    assert stderr == f"{WARNING}\n  {project_selection}\n{_target()}\n{NO_PLUGIN}\n"
    assert exit_code == 0
    assert json.loads(stdout)["command"] == "status"


@pytest.mark.usefixtures("journal_table")
def test_nothing_is_printed_without_leftover_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=True)

    exit_code, stdout, stderr = _run("status", "--config", str(project.config_path), "--json")

    assert stderr == ""
    assert exit_code == 0
    assert json.loads(stdout)["command"] == "status"


def test_a_saved_login_without_a_clickhouse_block_fails_with_the_error_that_names_the_block(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=False)
    login = _save_login(project)

    exit_code, stdout, stderr = _run("status", "--config", str(project.config_path))

    assert exit_code == 1
    assert stdout == ""
    assert stderr == (
        f"{WARNING}\n  {login}\n{NO_PLUGIN}\n"
        "clickhouse config is required for status (journal is stored in ClickHouse)\n"
    )


def test_a_saved_login_is_not_a_profile_outside_a_project_the_config_is_not_found(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=False)
    login = _save_login(project)
    empty = project.root / "empty"
    empty.mkdir()
    monkeypatch.chdir(empty)

    exit_code, stdout, stderr = _run("query", "SELECT 1")

    assert exit_code == 1
    assert stdout == ""
    assert stderr == (
        f"{WARNING}\n  {login}\n"
        f"No project config found at {empty / 'clickhouse.config.py'}, "
        f"and no profile config at {project.user_dir / 'config.py'}.\n"
        "Run 'chkit init' in a project, or create the profile config with a clickhouse "
        "block to query from any directory.\n"
    )


@pytest.mark.parametrize("args", [["obsessiondb", "login"], ["constructor"], ["__proto__"]])
def test_an_unknown_command_gets_the_warning_first_without_the_config_lines(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, args: list[str]
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=True)
    login = _save_login(project)

    exit_code, _stdout, stderr = _run(*args)

    assert exit_code == 1
    assert stderr == f"{WARNING}\n  {login}\nUnknown command: {args[0]}\n"


def test_an_empty_config_value_reads_the_selection_beside_the_default_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=False)
    project_selection = _save_selection(project.root / ".chkit")

    exit_code, _stdout, stderr = _run("obsessiondb", "--config=")

    assert exit_code == 1
    assert stderr == f"{WARNING}\n  {project_selection}\nUnknown command: obsessiondb\n"


@pytest.mark.parametrize(
    "args",
    [
        ["init"],
        ["init", "--help"],
        ["--help"],
        ["--help-plugins"],
        ["--version"],
        ["status", "--help"],
        ["migrate", "-h"],
        ["query", "--help"],
        ["plugin", "--help"],
    ],
)
def test_init_and_the_help_of_a_built_in_command_do_not_warn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, args: list[str]
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=False)
    _save_login(project)
    _save_selection(project.user_dir)
    _save_selection(project.root / ".chkit")

    exit_code, _stdout, stderr = _run(*args)

    assert (exit_code, stderr) == (0, "")


@pytest.mark.parametrize(
    "args",
    [
        ["status", "--help-plugins"],
        ["pull", "-h"],
        ["pull", "schema", "--help"],
        ["codegen", "-h"],
    ],
)
def test_a_help_that_reads_the_config_prints_the_warning_without_the_config_lines(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, args: list[str]
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=True)
    login = _save_login(project)

    exit_code, stdout, stderr = _run(*args)

    assert (exit_code, stderr) == (0, f"{WARNING}\n  {login}\n")
    assert stdout != ""


def test_the_plugin_listing_is_a_command_it_prints_the_config_lines_too(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=True, plugins="backfill")
    login = _save_login(project)

    exit_code, _stdout, stderr = _run("plugin")

    assert (exit_code, stderr) == (0, f"{WARNING}\n  {login}\n{_target()}\n{NO_PLUGIN}\n")


@pytest.mark.usefixtures("journal_table")
def test_a_config_that_lists_obsessiondb_gets_only_the_server_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=True, plugins=True)
    login = _save_login(project)

    exit_code, _stdout, stderr = _run("status", "--config", str(project.config_path), "--json")

    assert stderr == f"{WARNING}\n  {login}\n{_target()}\n"
    assert exit_code == 0


@pytest.mark.parametrize(
    ("args", "flag"),
    [
        (["status", "--service", "prod"], "--service"),
        (["status", "--nope", "prod"], "--nope"),
        (["generate", "--service=prod"], "--service"),
        (["migrate", "--service", "prod"], "--service"),
        (["drift", "--service", "prod"], "--service"),
        (["check", "--service", "prod"], "--service"),
        (["query", "SELECT 1", "--service", "prod"], "--service"),
        (["pull", "--service", "prod"], "--service"),
        (["snapshot", "rebuild", "--service", "prod"], "--service"),
        (["plugin", "backfill", "status", "--job-id", "job-1"], "--job-id"),
        (["plugin", "backfill", "status", "--service-slug", "prod"], "--service-slug"),
        (["plugin", "backfill", "status", "--service", "prod"], "--service"),
        (["plugin", "backfill", "status", "--nope", "x"], "--nope"),
    ],
)
def test_a_removed_flag_fails_as_an_unknown_flag(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, args: list[str], flag: str
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=False, plugins=True)

    result = _run(*args, "--config", str(project.config_path))

    assert result == (1, "", f"Unknown flag: {flag}\n")


@pytest.mark.parametrize(
    "args", [["obsessiondb", "login"], ["obsessiondb"], ["obsessiondb", "service", "list"]]
)
def test_the_obsessiondb_command_is_an_unknown_command(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, args: list[str]
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=False, plugins=True)

    exit_code, stdout, stderr = _run(*args, "--config", str(project.config_path))
    unknown = _run("nope", "login", "--config", str(project.config_path))

    assert (exit_code, stderr) == (1, "Unknown command: obsessiondb\n")
    assert unknown == (1, stdout, "Unknown command: nope\n")


@pytest.mark.parametrize("command", ["submit", "list", "login"])
def test_a_removed_plugin_command_is_unknown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: str
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=False, plugins=True)
    plugin = "obsessiondb" if command == "login" else "backfill"
    available = (
        "(none)" if plugin == "obsessiondb" else "plan, run, resume, status, cancel, doctor"
    )

    result = _run("plugin", plugin, command, "--config", str(project.config_path))

    assert result == (1, "", f'Unknown {plugin} command "{command}". Available: {available}.\n')


@pytest.mark.parametrize("plugins", ["backfill", True])
def test_local_on_a_backfill_command_prints_the_deprecation_and_the_command_still_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, plugins: bool | Literal["backfill"]
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=False, plugins=plugins)
    args = ["plugin", "backfill", "status", "--config", str(project.config_path), "--plan-id", PLAN_ID]

    with_flag = _run(*args, "--local")
    without = _run(*args)

    assert with_flag[2] == LOCAL_DEPRECATION + without[2]
    assert "Deprecated" not in without[2]
    assert with_flag[:2] == without[:2]


def test_local_on_a_command_that_fails_on_its_options_prints_only_the_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _create_project(tmp_path, monkeypatch, clickhouse=False, plugins="backfill")

    exit_code, stdout, stderr = _run(
        "plugin", "backfill", "status", "--plan-id", "bad", "--local", "--json"
    )

    assert (exit_code, stderr) == (2, "")
    assert json.loads(stdout) == {
        "ok": False,
        "command": "status",
        "error": "Invalid value for --plan-id. Expected a 16-char lowercase hex id.",
    }


def test_local_on_a_plan_without_a_target_prints_the_notice_before_the_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _create_project(tmp_path, monkeypatch, clickhouse=False, plugins="backfill")

    exit_code, stdout, stderr = _run("plugin", "backfill", "plan", "--local", "--json")

    assert (exit_code, stderr) == (2, LOCAL_DEPRECATION)
    assert json.loads(stdout) == {
        "ok": False,
        "command": "plan",
        "error": (
            "ClickHouse connection is required for backfill planning. "
            "Configure clickhouse in your clickhouse.config.py."
        ),
    }


def test_local_and_leftover_files_each_print_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _create_project(tmp_path, monkeypatch, clickhouse=False, plugins="backfill")
    login = _save_login(project)

    _exit_code, _stdout, stderr = _run(
        "plugin", "backfill", "status", "--plan-id", PLAN_ID, "--local", "--json"
    )

    assert stderr.startswith(f"{WARNING}\n  {login}\n{NO_PLUGIN}\n{LOCAL_DEPRECATION}")
    assert (stderr.count(WARNING), stderr.count(LOCAL_DEPRECATION)) == (1, 1)


@pytest.mark.parametrize(
    ("url", "server"),
    [
        ("https://db.example.com:8443", "https://db.example.com:8443"),
        ("https://db.example.com", "https://db.example.com"),
        ("https://db.example.com:443/", "https://db.example.com"),
        ("http://localhost:8123", "http://localhost:8123"),
        ("http://localhost:80", "http://localhost"),
        (
            "https://user:secret@Example.Host:8443/some/path?password=secret&x=1#part",
            "https://example.host:8443",
        ),
        ("https://user:p%40ss@db.example.com", "https://db.example.com"),
        ("http://clickhouse_1:8123", "http://clickhouse_1:8123"),
        ("http://[::1]:8123", "http://[::1]:8123"),
        ("http://[FE80::1]:08123", "http://[fe80::1]:8123"),
    ],
)
def test_the_target_names_the_server_without_credentials_path_or_query(
    url: str, server: str
) -> None:
    assert console_leftover_target(url, ["obsessiondb"]) == (
        f"With this config, SQL goes to {server}."
    )


@pytest.mark.parametrize(
    "url",
    [
        "http://admin:2024/pass@host:8123",
        "http://admin:2024?x@host:8123",
        "http://admin:2024#x@host:8123",
        "http://admin:123\\x@host:8123",
        "https://db.example\\private-token",
        "https://alice%3Asecret%40db.example",
        "https://user:p@ss@host:8443",
        "https://host:8443/db?email=a@b",
        "https://bad host",
        "http://[fe80::1%25eth0]:8123",
        "https://d\u00df.example",
        "https://db.example.com:",
        "https://db.example.com:8443\n",
        " https://db.example.com",
        "HTTPS://db.example.com",
        "clickhouse://db.example.com:9000",
        "db.example.com:8443",
        "user:secret@host",
        "not a url",
        "",
    ],
)
def test_the_target_prints_no_server_for_a_url_that_is_not_plain_http_or_https(url: str) -> None:
    assert console_leftover_target(url, ["obsessiondb"]) is None


def test_the_target_says_to_add_obsessiondb_when_it_is_not_among_the_loaded_plugins() -> None:
    assert console_leftover_target(None, ["backfill"]) == NO_PLUGIN
    assert console_leftover_target(None, []) == NO_PLUGIN
    assert console_leftover_target("http://localhost:8123", ["backfill"]) == (
        f"With this config, SQL goes to http://localhost:8123.\n{NO_PLUGIN}"
    )


def test_the_target_prints_nothing_with_obsessiondb_loaded_and_no_clickhouse_block() -> None:
    assert console_leftover_target(None, ["obsessiondb"]) is None
