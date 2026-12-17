from __future__ import annotations

import os
import re
from collections.abc import Sequence

from chkit.cli.user_config import USER_CREDENTIALS_FILE

_SERVICE_SELECTION_FILE = "obsessiondb.json"


def console_leftover_warning(user_dir: str, project_config_path: str) -> str | None:
    files = [
        path
        for path in (
            _join(user_dir, USER_CREDENTIALS_FILE),
            _join(user_dir, _SERVICE_SELECTION_FILE),
            _join(os.path.dirname(project_config_path), ".chkit", _SERVICE_SELECTION_FILE),
        )
        if os.path.exists(path)
    ]
    if not files:
        return None
    return "\n".join(
        [
            "Warning: chkit no longer uses the ObsessionDB console (shutdown date: "
            "1 January 2027). It ignores the saved login and service selection below and "
            "runs SQL through the clickhouse block of your config. Delete these files to "
            "remove this warning:",
            *(f"  {path}" for path in files),
        ]
    )


def console_leftover_target(url: str | None, plugins: Sequence[str]) -> str | None:
    lines: list[str] = []
    server = _plain_server(url) if url is not None else None
    if server is not None:
        lines.append(f"With this config, SQL goes to {server}.")
    if "obsessiondb" not in plugins:
        lines.append(
            "Your config does not list the obsessiondb() plugin. Add it to plugins to keep "
            "the ObsessionDB schema rules."
        )
    return "\n".join(lines) if lines else None


_PLAIN_URL = re.compile(
    r"(https?)://(?:(?:(?![/?#@\\])[!-~])*@)?([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?(?:[/?#](?:(?![@\\])[!-~])*)?"
)


def _plain_server(url: str) -> str | None:
    match = _PLAIN_URL.fullmatch(url)
    if match is None:
        return None
    scheme, host, port = match.groups()
    default_port = 443 if scheme == "https" else 80
    shown = "" if port is None or int(port) == default_port else f":{int(port)}"
    return f"{scheme}://{host.lower()}{shown}"


def _join(*parts: str) -> str:
    return os.path.normpath(os.path.join(*parts))
