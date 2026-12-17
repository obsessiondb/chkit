from __future__ import annotations

import os

from chkit.cli.user_config import USER_CREDENTIALS_FILE
from chkit.core.model import ChxResolvedConfig
from chkit.core.url import url_origin
from chkit.plugins import ChxPlugin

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


def console_leftover_target(config: ChxResolvedConfig) -> str | None:
    lines: list[str] = []
    clickhouse = config.clickhouse
    origin = _http_origin(clickhouse.url) if clickhouse is not None else None
    if clickhouse is not None and origin is not None:
        lines.append(f"With this config, SQL goes to {origin}, database {clickhouse.database}.")
    if not any(
        isinstance(plugin, ChxPlugin) and plugin.manifest.name == "obsessiondb"
        for plugin in config.plugins
    ):
        lines.append(
            "Your config does not list the obsessiondb() plugin. Add it to plugins to keep "
            "the ObsessionDB schema rules."
        )
    return "\n".join(lines) if lines else None


def _http_origin(url: str) -> str | None:
    try:
        origin = url_origin(url)
    except ValueError:
        return None
    return origin if origin.startswith(("http://", "https://")) else None


def _join(*parts: str) -> str:
    return os.path.normpath(os.path.join(*parts))
