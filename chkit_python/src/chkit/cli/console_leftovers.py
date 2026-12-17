from __future__ import annotations

import os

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
            "Warning: the ObsessionDB console is gone. chkit ignores the saved login and "
            "service selection below and runs SQL through the clickhouse block of your "
            "config. Delete these files to remove this warning:",
            *(f"  {path}" for path in files),
        ]
    )


def _join(*parts: str) -> str:
    return os.path.normpath(os.path.join(*parts))
