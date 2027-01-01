from __future__ import annotations

from collections.abc import Mapping
from typing import Any


def passed_flags(values: Mapping[str, Any]) -> dict[str, Any]:
    return {
        name: value for name, value in values.items() if value is not None and value is not False
    }
