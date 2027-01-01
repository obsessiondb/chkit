from __future__ import annotations

from collections.abc import Callable
from typing import Any

import clickhouse_connect  # type: ignore[import-untyped]
import pytest

from tests.e2e_testkit import live_env_to_client_kwargs, resolve_live_env


class _QueryClient:
    # raw_query, because clickhouse-connect cannot decode the EXPLAIN AST text as typed columns.
    def __init__(self, client: Any) -> None:
        self._client = client

    def query(self, sql: str) -> None:
        self._client.raw_query(sql, fmt="TSVRaw")

    def close(self) -> None:
        self._client.close()


def _strip_for_explain(sql: str) -> str:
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
    params = live_env_to_client_kwargs(resolve_live_env())
    try:
        client = clickhouse_connect.get_client(**params)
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
    raw = ch_client._client.query("SELECT version() AS v").result_rows[0][0]
    return _parse_version(str(raw))


@pytest.fixture
def assert_valid_sql(ch_client: _QueryClient) -> Callable[[str], None]:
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
    clock = PropagationClock()
    monkeypatch.setattr("chkit.clickhouse.ddl_propagation.time", clock)
    return clock


@pytest.fixture
def single_replica(monkeypatch: pytest.MonkeyPatch) -> None:
    # The probe would consume one of the answers a fake client scripts.
    monkeypatch.setattr("chkit.clickhouse.ddl_propagation.resolve_replica_fanout", lambda *_: None)
    monkeypatch.setattr("chkit.cli.journal_store.resolve_replica_fanout_or_raise", lambda *_: None)


@pytest.fixture(autouse=True)
def _isolated_user_config_dir(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Keeps the developer's ~/.config/chkit out of the tests.
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path_factory.mktemp("xdg")))


def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    # --dist loadgroup hands out tests in this order, so the longest ones start at once.
    items.sort(key=lambda item: item.path.name != "test_cutover_e2e.py")
