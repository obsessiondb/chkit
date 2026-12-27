"""Pytest fixtures shared across the suite."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import clickhouse_connect  # type: ignore[import-untyped]
import pytest

from tests.e2e_testkit import live_env_to_client_kwargs, resolve_live_env


class _QueryClient:
    """Tiny wrapper used by the e2e SQL validation tests.

    For ``EXPLAIN AST`` we only care that the server-side parser accepts the
    statement; we don't want clickhouse-connect's typed result decoder to try
    to interpret the AST text dump as typed columns. ``raw_query`` skips that.
    """

    def __init__(self, client: Any) -> None:
        self._client = client

    def query(self, sql: str) -> None:
        # raw_query returns bytes from the HTTP body; we discard them.
        self._client.raw_query(sql, fmt="TSVRaw")

    def close(self) -> None:
        self._client.close()


def _strip_for_explain(sql: str) -> str:
    """Strip trailing `;` and the optional `SYNC` keyword before EXPLAIN AST."""
    cleaned = sql.rstrip().removesuffix(";").rstrip()
    if cleaned.upper().endswith(" SYNC"):
        cleaned = cleaned[: -len(" SYNC")].rstrip()
    return cleaned


def _parse_version(raw: str) -> tuple[int, ...]:
    parts: list[int] = []
    for token in raw.split("."):
        digits = ""
        for ch in token:
            if ch.isdigit():
                digits += ch
            else:
                break
        if not digits:
            break
        parts.append(int(digits))
    return tuple(parts)


@pytest.fixture(scope="session")
def ch_client() -> Any:
    """Session-scoped ClickHouse client. Hard-fails if connection is impossible."""
    params = live_env_to_client_kwargs(resolve_live_env())
    try:
        client = clickhouse_connect.get_client(**params)
        # eager connection check
        client.query("SELECT 1")
    except Exception as exc:
        msg = (
            f"Failed to connect to ClickHouse at {params['host']}:{params['port']} "
            f"(secure={params['secure']}, user={params['username']}, "
            f"database={params['database']}). Start the local "
            f"stack with bun run infra:up, or check CLICKHOUSE_* for test:obsessiondb. "
            f"Original error: {exc!r}"
        )
        pytest.fail(msg, pytrace=False)
    wrapper = _QueryClient(client)
    yield wrapper
    wrapper.close()


@pytest.fixture(scope="session")
def ch_server_version(ch_client: Any) -> tuple[int, ...]:
    """Parse the server version once per session for feature gating."""
    raw = ch_client._client.query("SELECT version() AS v").result_rows[0][0]
    return _parse_version(str(raw))


@pytest.fixture
def assert_valid_sql(ch_client: _QueryClient) -> Callable[[str], None]:
    """Returns a callable that asserts a SQL statement parses via EXPLAIN AST."""

    def _assert(sql: str) -> None:
        cleaned = _strip_for_explain(sql)
        try:
            ch_client.query(f"EXPLAIN AST {cleaned}")
        except Exception as exc:
            pytest.fail(
                f"Invalid SQL:\n{cleaned}\n\nClickHouse error:\n{exc}",
                pytrace=False,
            )

    return _assert


class PropagationClock:
    """A clock for the propagation waits that only moves when they sleep."""

    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


@pytest.fixture
def propagation_clock(monkeypatch: pytest.MonkeyPatch) -> PropagationClock:
    """Run the propagation waits on a fake clock: no real sleeps, and each
    0.5 s sleep moves the 30 s deadline closer, so a wait that never passes
    gives up after 60 checks (#719)."""
    clock = PropagationClock()
    monkeypatch.setattr("chkit.clickhouse.ddl_propagation.time", clock)
    return clock


@pytest.fixture
def single_replica(monkeypatch: pytest.MonkeyPatch) -> None:
    """Pin the replica probe to a single replica (#265).

    Unit tests whose fake clients script every query model a single-replica
    server; without this the probe would consume one of their scripted answers.
    """
    monkeypatch.setattr("chkit.clickhouse.ddl_propagation.resolve_replica_fanout", lambda *_: None)
    monkeypatch.setattr("chkit.cli.journal_store.resolve_replica_fanout_or_raise", lambda *_: None)


@pytest.fixture(autouse=True)
def _isolated_user_config_dir(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Keep the developer's ``~/.config/chkit`` out of every test: a profile
    config there is layered under every project config, and a leftover
    ObsessionDB login prints a warning on stderr, as in TS. Tests that need a
    user config dir set their own."""
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path_factory.mktemp("xdg")))


def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    """Run the cutover scenarios first: each takes over a minute.

    ``bun run test`` runs the suite with ``-n 8 --dist loadgroup``, which hands
    out one test at a time in this order, so each scenario starts at once on
    its own worker and the rest of the suite fills the other workers.
    ``--dist load`` would send them to one worker in a single batch.
    """
    items.sort(key=lambda item: item.path.name != "test_cutover_e2e.py")
