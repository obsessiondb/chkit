from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path
from typing import Any

from chkit.cli.config_merge import merge_user_config
from chkit.cli.user_config import get_user_profile_config_path
from chkit.core.model import (
    ChxConfigEnv,
    ChxResolvedConfig,
    ChxUserConfig,
    resolve_config,
)


def _load_module(config_path: Path, module_name: str) -> Any:
    spec = importlib.util.spec_from_file_location(module_name, config_path)
    if spec is None or spec.loader is None:
        msg = f"Unable to load config module from {config_path}"
        raise RuntimeError(msg)
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


DEFAULT_CONFIG_FILE = "clickhouse.config.py"

PROJECT_ONLY_COMMANDS = frozenset(
    {"generate", "migrate", "status", "drift", "check", "snapshot", "codegen", "pull"}
)


class ConfigNotFoundError(FileNotFoundError):
    pass


class ProjectConfigRequiredError(RuntimeError):
    code = "project_config_required"


def _read_raw_config(path: Path, env: ChxConfigEnv | None, module_name: str) -> Any:
    module = _load_module(path, module_name)
    raw_config = getattr(module, "config", None)
    if raw_config is None:
        msg = f"Config file {path} must export a `config` attribute"
        raise AttributeError(msg)

    if callable(raw_config) and not isinstance(raw_config, ChxUserConfig):
        raw_config = raw_config(env if env is not None else ChxConfigEnv())
    return raw_config


def _to_user_config(raw_config: Any) -> ChxUserConfig:
    return (
        raw_config
        if isinstance(raw_config, ChxUserConfig)
        else ChxUserConfig.model_validate(raw_config)
    )


def _read_profile_config(env: ChxConfigEnv | None) -> ChxUserConfig | None:
    profile_path = get_user_profile_config_path()
    if not profile_path.exists():
        return None
    return _to_user_config(_read_raw_config(profile_path, env, "chkit_profile_config"))


def resolve_like_node(path: Path) -> str:
    # Path.resolve would follow symlinks.
    resolved = os.path.abspath(path)
    # POSIX ``abspath`` keeps exactly two leading slashes.
    if resolved.startswith("//") and not resolved.startswith("///"):
        resolved = resolved[1:]
    return resolved


def load_config(
    config_path: Path | None = None,
    env: ChxConfigEnv | None = None,
    *,
    allow_profile_only: bool = False,
) -> ChxResolvedConfig:
    path = config_path if config_path is not None else Path(DEFAULT_CONFIG_FILE)
    if path.exists():
        user_config = _to_user_config(_read_raw_config(path, env, "chkit_user_config"))
        profile = _read_profile_config(env)
        if profile is not None:
            user_config = merge_user_config(profile, user_config)
        return resolve_config(user_config)

    shown_path = resolve_like_node(path)
    if config_path is not None:
        msg = f"Config not found at {shown_path}."
        raise ConfigNotFoundError(msg)

    command = env.command if env is not None else None
    profile = _read_profile_config(env)
    if profile is None:
        profile_path = resolve_like_node(get_user_profile_config_path())
        if command == "query":
            msg = (
                f"No project config found at {shown_path}, "
                f"and no profile config at {profile_path}.\n"
                "Run 'chkit init' in a project, or create the profile config with a "
                "clickhouse block to query from any directory."
            )
        else:
            msg = (
                f"Config not found at {shown_path}.\n"
                "Run 'chkit init' in your project, or create the profile config "
                f"{profile_path} to use chkit from any directory."
            )
        raise ConfigNotFoundError(msg)
    if command in PROJECT_ONLY_COMMANDS and not allow_profile_only:
        msg = (
            f'Command "{command}" requires a project config ({DEFAULT_CONFIG_FILE}) '
            "in the current directory.\n"
            "You are running chkit from a user profile (no local config found)."
        )
        raise ProjectConfigRequiredError(msg)
    return resolve_config(profile)


def loaded_config_path(config_path: Path | None = None) -> str:
    path = config_path if config_path is not None else Path(DEFAULT_CONFIG_FILE)
    if config_path is not None or path.exists():
        return str(path)
    return str(get_user_profile_config_path())
