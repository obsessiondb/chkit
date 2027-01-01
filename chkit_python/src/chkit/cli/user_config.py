from __future__ import annotations

import os
from pathlib import Path
from typing import Final

USER_PROFILE_CONFIG_FILE: Final[str] = "config.py"

USER_CREDENTIALS_FILE: Final[str] = "credentials.json"
# Left behind by the removed ObsessionDB console.


def get_user_config_dir() -> Path:
    xdg = os.environ.get("XDG_CONFIG_HOME")
    base = Path(xdg) if xdg else Path.home() / ".config"
    return base / "chkit"


def get_user_profile_config_path() -> Path:
    return get_user_config_dir() / USER_PROFILE_CONFIG_FILE


__all__ = [
    "USER_CREDENTIALS_FILE",
    "USER_PROFILE_CONFIG_FILE",
    "get_user_config_dir",
    "get_user_profile_config_path",
]
