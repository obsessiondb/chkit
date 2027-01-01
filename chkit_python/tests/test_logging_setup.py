from __future__ import annotations

import logging
from collections.abc import Iterator

import pytest

from chkit.cli import logging_setup
from chkit.cli.logging_setup import (
    configure_cli_logging,
    debug,
    is_debug_enabled,
)


@pytest.fixture(autouse=True)
def _isolated_chkit_logger(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    # A handler left in place would write to a closed stderr in every later test of the worker.
    logger = logging.getLogger("chkit")
    handlers, level, propagate = logger.handlers[:], logger.level, logger.propagate
    monkeypatch.setattr(logging_setup, "_CONFIGURED", False)
    logger.handlers.clear()
    yield
    logger.handlers[:] = handlers
    logger.setLevel(level)
    logger.propagate = propagate


def test_is_debug_enabled_false_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CHKIT_DEBUG", raising=False)
    assert is_debug_enabled() is False


def test_is_debug_enabled_for_1(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CHKIT_DEBUG", "1")
    assert is_debug_enabled() is True


def test_is_debug_enabled_for_true(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CHKIT_DEBUG", "true")
    assert is_debug_enabled() is True


def test_is_debug_enabled_rejects_other_values(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CHKIT_DEBUG", "yes")
    assert is_debug_enabled() is False


def test_configure_attaches_handler_when_debug_on(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("CHKIT_DEBUG", "1")
    configure_cli_logging()
    logger = logging.getLogger("chkit")
    assert logger.level == logging.DEBUG
    assert len(logger.handlers) >= 1


def test_configure_idempotent(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CHKIT_DEBUG", "1")
    configure_cli_logging()
    handler_count = len(logging.getLogger("chkit").handlers)
    configure_cli_logging()
    assert len(logging.getLogger("chkit").handlers) == handler_count


def test_debug_writes_when_enabled(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("CHKIT_DEBUG", "1")
    debug("test", "hello", detail={"k": 1})
    captured = capsys.readouterr()
    assert "hello" in captured.err
    assert "'k': 1" in captured.err


def test_debug_silent_when_disabled(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.delenv("CHKIT_DEBUG", raising=False)
    debug("test", "hello")
    assert capsys.readouterr().err == ""
