from __future__ import annotations

from chkit.core.flags import FlagDef, MissingFlagValueError, expand_short_flags

GLOBAL_FLAGS: list[FlagDef] = [
    {"name": "--help-plugins", "type": "boolean"},
    {"name": "--config", "short": "-c", "type": "string"},
    {"name": "--json", "type": "boolean"},
]
_LEADING_FLAGS: list[FlagDef] = [
    *GLOBAL_FLAGS,
    {"name": "--table", "short": "-t", "type": "string"},
]


def normalize_global_args(argv: list[str]) -> list[str]:
    by_name = {flag["name"]: flag for flag in _LEADING_FLAGS}
    leading: list[str] = []
    index = 0
    while index < len(argv):
        token = expand_short_flags([argv[index]], _LEADING_FLAGS)[0]
        name, equal, _value = token.partition("=")
        flag = by_name.get(name)
        if flag is None:
            break
        leading.append(token)
        index += 1
        if flag["type"] != "boolean" and not equal:
            if index >= len(argv) or argv[index].startswith("--"):
                raise MissingFlagValueError(name)
            leading.append(argv[index])
            index += 1
    if index == 0:
        return argv
    if index == len(argv):
        return ["--help", *leading]
    return [argv[index], *leading, *argv[index + 1 :]]


def extract_config_path(argv: list[str]) -> str | None:
    config_path: str | None = None
    index = 0
    while index < len(argv):
        token = argv[index]
        if token == "--":
            break
        if token == "--config":
            if index + 1 >= len(argv) or argv[index + 1].startswith("--"):
                raise MissingFlagValueError("--config")
            config_path = argv[index + 1]
            index += 1
        elif token.startswith("--config="):
            config_path = token[len("--config=") :]
        index += 1
    return config_path
