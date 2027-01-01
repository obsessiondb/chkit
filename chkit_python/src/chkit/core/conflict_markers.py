from __future__ import annotations

import re
from typing import Final

# `conflict-marker-size` can make git's markers longer than 7 characters.
_CONFLICT_MARKER_LINE: Final[re.Pattern[str]] = re.compile(
    r"^(?:<{7,}|>{7,}|\|{7,})(?:[ \t].*)?$|^={7,}[ \t]*$"
)
_LINE_BREAK: Final[re.Pattern[str]] = re.compile(r"\r?\n")


def has_conflict_markers(text: str) -> bool:
    return any(_CONFLICT_MARKER_LINE.fullmatch(line) for line in _LINE_BREAK.split(text))
