from __future__ import annotations

import logging
import os
from typing import Any

_CONFIGURED = False


def is_debug_enabled() -> bool:
    return os.environ.get("CHKIT_DEBUG", "").strip().lower() in {"1", "true"}


def configure_cli_logging() -> None:
    global _CONFIGURED  # noqa: PLW0603
    if _CONFIGURED:
        return
    _CONFIGURED = True

    if not is_debug_enabled():
        logging.getLogger("chkit").setLevel(logging.WARNING)
        return

    handler = logging.StreamHandler()
    handler.setFormatter(
        logging.Formatter("%(asctime)s [%(name)s] %(message)s")
    )
    root = logging.getLogger("chkit")
    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(logging.DEBUG)
    root.propagate = False


def debug(category: str, message: str, detail: Any = None) -> None:
    if not is_debug_enabled():
        return
    configure_cli_logging()
    logger = logging.getLogger(f"chkit.{category}")
    if detail is None:
        logger.debug(message)
    else:
        logger.debug("%s | %r", message, detail)
