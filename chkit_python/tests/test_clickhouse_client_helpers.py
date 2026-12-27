"""Tests for the small connection/error helpers on ``chkit.clickhouse``.

These don't need a live ClickHouse — they exercise the pure utility surface
(``insert`` row-shape coercion, ``is_unknown_database_error``,
``clickhouse_error_message``, ``format_connection_error`` auth-vs-network
branching, ``wrap_connection_error``).
"""

from __future__ import annotations

import socket
import threading
import time
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock
from urllib.parse import urlparse

import clickhouse_connect  # type: ignore[import-untyped]
import pytest
import urllib3
from clickhouse_connect import common
from clickhouse_connect.driver import client as driver_client  # type: ignore[import-untyped]
from clickhouse_connect.driver import (
    httpclient,
    httputil,
)
from clickhouse_connect.driver.exceptions import DatabaseError  # type: ignore[import-untyped]
from clickhouse_connect.driver.httpclient import HttpClient  # type: ignore[import-untyped]
from pytest_httpx import HTTPXMock
from urllib3 import Timeout
from urllib3.connection import HTTPConnection
from urllib3.exceptions import ProtocolError

from chkit.clickhouse import (
    ClickHouseClient,
    ClickHouseConnectionError,
    format_connection_error,
    is_unknown_database_error,
    wrap_connection_error,
)
from chkit.clickhouse.client import (
    _CURRENT_SEND,
    SEND_ADMISSION,
    SUBMIT_CONNECT_TIMEOUT_SECONDS,
    SendAbandonedError,
    SendNotAdmittedError,
    _dispose_pool,
    _own_pool_manager,
    _Send,
    _SendHTTPSConnectionPool,
    clickhouse_error_message,
    install_send_hook,
)
from chkit.clickhouse.control import run_control_request
from chkit.core.model import ChxResolvedClickHouseConfig
from chkit_plugin_backfill.plugin import _ThreadLocalExecutor


def _stub_client() -> tuple[ClickHouseClient, MagicMock]:
    fake = MagicMock()
    fake.server_settings = {}
    cfg = ChxResolvedClickHouseConfig(
        url="http://localhost:8123",
        username="default",
        password="",
        database="default",
        secure=False,
    )
    return ClickHouseClient(fake, cfg), fake


# ---------- insert ----------


def test_insert_with_list_of_dicts_infers_columns() -> None:
    client, fake = _stub_client()
    client.insert("events", [{"id": 1, "name": "a"}, {"id": 2, "name": "b"}])
    args, kwargs = fake.insert.call_args
    assert args[0] == "events"
    assert args[1] == [[1, "a"], [2, "b"]]
    assert kwargs["column_names"] == ["id", "name"]
    assert "transport_settings" not in kwargs


def test_insert_with_list_of_lists_requires_column_names() -> None:
    client, _fake = _stub_client()
    with pytest.raises(ValueError, match="column_names"):
        client.insert("events", [[1, "a"]])


def test_insert_with_list_of_lists_passes_through() -> None:
    client, fake = _stub_client()
    client.insert("events", [[1, "a"]], column_names=["id", "name"])
    args, kwargs = fake.insert.call_args
    assert args[1] == [[1, "a"]]
    assert kwargs["column_names"] == ["id", "name"]


def test_insert_empty_rows_is_noop() -> None:
    client, fake = _stub_client()
    client.insert("events", [])
    fake.insert.assert_not_called()


def test_insert_passes_database_kwarg() -> None:
    client, fake = _stub_client()
    client.insert("events", [{"id": 1}], database="analytics")
    _, kwargs = fake.insert.call_args
    assert kwargs["database"] == "analytics"


# ---------- is_unknown_database_error ----------


def test_is_unknown_database_error_matches_code_81() -> None:
    err = RuntimeError(
        "Code: 81. DB::Exception: Database `foo` doesn't exist. (UNKNOWN_DATABASE)"
    )
    assert is_unknown_database_error(err) is True


def test_is_unknown_database_error_matches_name_only() -> None:
    err = RuntimeError("Server says: UNKNOWN_DATABASE foo")
    assert is_unknown_database_error(err) is True


def test_is_unknown_database_error_rejects_unrelated() -> None:
    assert is_unknown_database_error(RuntimeError("Code: 42. Anything else.")) is False


# ---------- execute ----------


def test_execute_retries_unknown_database_without_the_database() -> None:
    client, fake = _stub_client()
    fake.command.side_effect = [
        DatabaseError("Code: 81. DB::Exception: Database x does not exist. (UNKNOWN_DATABASE)"),
        None,
    ]

    client.execute("CREATE DATABASE IF NOT EXISTS x")

    assert fake.command.call_count == 2
    assert all(call.kwargs["transport_settings"] == {"X-DDL": "1"} for call in fake.command.call_args_list)
    assert "use_database" not in fake.command.call_args_list[0].kwargs
    assert fake.command.call_args_list[1].kwargs["use_database"] is False


def test_execute_sends_no_asynchronous_insert_as_ts_does() -> None:
    """A write is stored when it returns, as TS sends with every command
    (#767, #790). A caller's setting still wins. A user that cannot change a
    setting it already has at chkit's value gets the server's own error, and
    one fixed at another value is refused before anything is sent, as the
    server refuses TS's write."""
    client, fake = _stub_client()
    fake.server_settings = {
        "async_insert": SimpleNamespace(readonly=False, value="1"),
        "wait_for_async_insert": SimpleNamespace(readonly=False, value="0"),
    }

    client.execute("INSERT INTO t VALUES (1)")
    client.execute("INSERT INTO t VALUES (1)", settings={"async_insert": 1, "max_threads": 2})
    fake.server_settings = {
        "async_insert": SimpleNamespace(readonly=True, value="0"),
        "wait_for_async_insert": SimpleNamespace(readonly=True, value="1"),
    }
    client.execute("INSERT INTO t VALUES (2)")

    assert [call.kwargs["settings"] for call in fake.command.call_args_list] == [
        {"async_insert": 0, "wait_for_async_insert": 1},
        {"async_insert": 1, "wait_for_async_insert": 1, "max_threads": 2},
        {},
    ]

    for name, fixed in [("async_insert", "1"), ("wait_for_async_insert", "0")]:
        fake.server_settings = {
            "async_insert": SimpleNamespace(readonly=False, value="0"),
            "wait_for_async_insert": SimpleNamespace(readonly=False, value="1"),
            name: SimpleNamespace(readonly=True, value=fixed),
        }
        with pytest.raises(RuntimeError, match=f"Setting {name} is fixed at {fixed}"):
            client.execute("INSERT INTO t VALUES (3)")
    assert fake.command.call_count == 3

    # A readonly = 1 user cannot write at all: the server says so.
    fake.server_settings = {
        "readonly": SimpleNamespace(readonly=True, value="1"),
        "async_insert": SimpleNamespace(readonly=True, value="1"),
    }
    client.execute("INSERT INTO t VALUES (4)")
    assert fake.command.call_args.kwargs["settings"] == {}


def test_durable_insert_settings_are_defaults_sent_after_the_callers_others() -> None:
    """#790: a caller's value of either setting is sent as written, and both go
    after the caller's other settings, since the server applies a request's
    settings in order and a settings profile would otherwise change them. One
    the user cannot change is checked in plain form, as TS's server does."""
    client, fake = _stub_client()
    fake.server_settings = {
        "async_insert": SimpleNamespace(readonly=False, value="0"),
        "wait_for_async_insert": SimpleNamespace(readonly=False, value="1"),
    }
    client.execute("INSERT INTO t VALUES (1)", settings={"async_insert": "TRUE", "profile": "bulk"})
    client.execute("INSERT INTO t VALUES (2)", settings={"profile": "bulk", "max_threads": 2})
    sent = [call.kwargs["settings"] for call in fake.command.call_args_list]
    assert [list(settings.items()) for settings in sent] == [
        [("profile", "bulk"), ("async_insert", "TRUE"), ("wait_for_async_insert", 1)],
        [("profile", "bulk"), ("max_threads", 2), ("async_insert", 0),
         ("wait_for_async_insert", 1)],
    ]

    fake.server_settings = {
        "async_insert": SimpleNamespace(readonly=True, value="1"),
        "wait_for_async_insert": SimpleNamespace(readonly=False, value="1"),
    }
    client.execute("INSERT INTO t VALUES (3)", settings={"async_insert": "true"})
    assert fake.command.call_args.kwargs["settings"] == {"wait_for_async_insert": 1}
    with pytest.raises(
        RuntimeError,
        match="Setting async_insert is fixed at 1 for this ClickHouse user, and this write "
        "sends async_insert = false",
    ):
        client.execute("INSERT INTO t VALUES (4)", settings={"async_insert": "false"})
    assert fake.command.call_count == 3


def test_every_driver_accepts_a_settings_profile(monkeypatch: pytest.MonkeyPatch) -> None:
    """#790: clickhouse-connect refuses a setting system.settings does not
    list, and ``profile`` is none; TS sends it, and the server applies it."""
    monkeypatch.setattr(clickhouse_connect, "get_client", lambda **_kwargs: MagicMock(
        valid_transport_settings={"database", "query_id"}
    ))
    client = ClickHouseClient.connect(
        ChxResolvedClickHouseConfig(
            url="http://localhost:8123", username="default", password="pw",
            database="analytics", secure=False,
        )
    )
    assert client._client.valid_transport_settings == {"database", "query_id", "profile"}
    assert "profile" in client.open_concurrent()._client.valid_transport_settings


def test_tracked_execute_applies_the_same_durable_settings_check_as_execute() -> None:
    """#790: a setting fixed at chkit's value is left out, one fixed at another
    value is refused before an id is recorded or anything is sent."""
    client, fake = _stub_client()
    recorded: list[str] = []

    def record() -> str:
        recorded.append("id")
        return "id"

    fake.server_settings = {
        "async_insert": SimpleNamespace(readonly=True, value="0"),
        "wait_for_async_insert": SimpleNamespace(readonly=False, value="0"),
    }
    client.execute_tracked("INSERT INTO t VALUES (1)", lambda: None, record)
    assert fake.command.call_args.kwargs["settings"] == {
        "wait_end_of_query": 1, "wait_for_async_insert": 1, "query_id": "id",
    }
    fake.server_settings = {
        "async_insert": SimpleNamespace(readonly=True, value="1"),
        "wait_for_async_insert": SimpleNamespace(readonly=False, value="0"),
    }
    with pytest.raises(RuntimeError, match="Setting async_insert is fixed at 1"):
        client.execute_tracked("INSERT INTO t VALUES (2)", lambda: None, record)
    assert recorded == ["id"]
    assert fake.command.call_count == 1


def test_submit_reads_the_durable_settings_of_the_driver_it_sends_through(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#790: submit sends through a driver of its own, whose settings snapshot
    may differ from the main driver's; it is the sender's that decides."""
    durable = {
        "async_insert": SimpleNamespace(readonly=False, value="0"),
        "wait_for_async_insert": SimpleNamespace(readonly=True, value="1"),
    }
    drivers: list[MagicMock] = []

    def fake_get_client(**kwargs: object) -> MagicMock:
        driver = MagicMock()
        driver.server_settings = (
            {**durable, "wait_for_async_insert": SimpleNamespace(readonly=True, value="0")}
            if kwargs.get("autogenerate_session_id") is False
            else durable
        )
        drivers.append(driver)
        return driver

    monkeypatch.setattr(clickhouse_connect, "get_client", fake_get_client)
    client = ClickHouseClient.connect(
        ChxResolvedClickHouseConfig(
            url="http://localhost:8123", username="default", password="pw",
            database="analytics", secure=False,
        )
    )
    with pytest.raises(RuntimeError, match="Setting wait_for_async_insert is fixed at 0"):
        client.submit("INSERT INTO t VALUES (1)", query_id="q1")
    [_, submit_driver] = drivers
    submit_driver.command.assert_not_called()


def test_execute_reraises_other_database_errors_without_retry() -> None:
    client, fake = _stub_client()
    fake.command.side_effect = DatabaseError("Code: 62. DB::Exception: Syntax error. (SYNTAX_ERROR)")

    with pytest.raises(DatabaseError, match="Code: 62"):
        client.execute("CREATE TABL x")

    assert fake.command.call_count == 1


def test_tracked_execute_records_a_fresh_id_for_the_database_fallback() -> None:
    client, fake = _stub_client()
    fake.server_settings = {
        "async_insert": SimpleNamespace(readonly=False, value="1"),
        "wait_for_async_insert": SimpleNamespace(readonly=False, value="0"),
    }
    fake.command.side_effect = [DatabaseError("Code: 81. UNKNOWN_DATABASE"), None]
    events: list[str] = []
    ids = iter(["first", "fallback"])

    def record() -> str:
        query_id = next(ids)
        events.append(query_id)
        return query_id

    client.execute_tracked("INSERT INTO t SELECT 1", lambda: events.append("check"), record,
                           {"max_threads": 2, "query_id": "ignored"})

    assert events == ["check", "first", "check", "check", "fallback", "check"]
    assert [call.kwargs["settings"] for call in fake.command.call_args_list] == [
        {"wait_end_of_query": 1, "async_insert": 0, "wait_for_async_insert": 1, "max_threads": 2,
         "query_id": "first"},
        {"wait_end_of_query": 1, "async_insert": 0, "wait_for_async_insert": 1, "max_threads": 2,
         "query_id": "fallback"},
    ]
    assert [call.kwargs["use_database"] for call in fake.command.call_args_list] == [True, False]


def test_tracked_execute_rechecks_after_durable_intent() -> None:
    client, fake = _stub_client()
    held = True

    def record() -> str:
        nonlocal held
        held = False
        return "never-sent"

    def check() -> None:
        if not held:
            raise RuntimeError("lock lost while recording intent")

    with pytest.raises(RuntimeError, match="lock lost while recording intent"):
        client.execute_tracked("INSERT INTO t SELECT 1", check, record)
    fake.command.assert_not_called()


def test_tracked_execute_does_not_replay_driver_http_requests() -> None:
    client, fake = _stub_client()
    pool = fake.http

    def command(*_args: object, **_kwargs: object) -> None:
        fake.http.request("POST", "http://localhost/")
        fake.http.request("POST", "http://localhost/")

    fake.command.side_effect = command
    with pytest.raises(RuntimeError, match="cannot be replayed"):
        client.execute_tracked("INSERT INTO t SELECT 1", lambda: None, lambda: "one-send")
    pool.request.assert_called_once_with("POST", "http://localhost/", retries=False)
    assert fake.http is pool


def test_tracked_execute_blocks_the_pinned_drivers_remote_close_retry() -> None:
    client, fake = _stub_client()
    fake.headers = {}
    fake.params = {}
    fake._send_progress = False
    fake._progress_interval = None
    fake._autogenerate_query_id = False
    fake.url = "http://localhost:8123"
    fake.server_host_name = None
    pool = fake.http
    error = ProtocolError("remote closed")
    error.__context__ = ConnectionResetError("reset")
    pool.request.side_effect = error

    def command(statement: str, **_kwargs: object) -> None:
        HttpClient._raw_request(fake, statement, {})

    fake.command.side_effect = command
    with pytest.raises(RuntimeError, match="cannot be replayed"):
        client.execute_tracked("INSERT INTO t SELECT 1", lambda: None, lambda: "one-send")
    assert pool.request.call_count == 1
    assert pool.request.call_args.kwargs["retries"] is False


# #765: a backfill chunk resent under its attempt id after a connection reset

def _write_body(body: object) -> None:
    """Read the body as urllib3 does once the headers are written."""
    if body is not None and not isinstance(body, (bytes, str)):
        for _chunk in body:  # type: ignore[attr-defined]
            pass

class _FakePoolManager:
    """A urllib3 PoolManager stand-in: ``request`` enters ``urlopen``, as the
    real one does; ``urlopen`` records each request, optionally failing or
    pausing first."""

    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.urlopened: list[str] = []
        self.gates: dict[str, threading.Event] = {}

    def request(self, method: str, url: str, **kwargs: object) -> object:
        gate = self.gates.get(url)
        if gate is not None:
            gate.wait(5)
        return self.urlopen(method, url, **kwargs)

    def clear(self) -> None:
        pass

    def urlopen(self, method: str, url: str, **kwargs: object) -> object:
        _write_body(kwargs.get("body"))
        self.urlopened.append(url)
        if self.error is not None:
            raise self.error
        return MagicMock(status=200)


def _send_once_client(
    pool: _FakePoolManager, *, hook: bool = True
) -> tuple[ClickHouseClient, MagicMock]:
    client, _fake = _stub_client()
    if hook:
        install_send_hook(pool)
    driver = MagicMock()
    driver.headers = {}
    driver.params = {}
    driver._send_progress = False
    driver._progress_interval = None
    driver._autogenerate_query_id = False
    driver.url = "http://localhost:8123"
    driver.server_host_name = None
    driver.http = pool
    driver.server_settings = {}
    client._send_once_client = driver
    return client, driver


# #765: a backfill chunk resent under its attempt id after a connection reset
# could run twice before any read sees either run.
def test_submit_once_blocks_the_pinned_drivers_remote_close_retry() -> None:
    error = ProtocolError("remote closed")
    error.__context__ = ConnectionResetError("reset")
    pool = _FakePoolManager(error)
    client, driver = _send_once_client(pool)
    driver.command.side_effect = lambda statement, **_kw: HttpClient._raw_request(driver, statement, {})

    with pytest.raises(RuntimeError, match="cannot be resent after a connection failure"):
        client.submit_once("INSERT INTO t SELECT 1", "backfill-plan-c1")
    assert len(pool.urlopened) == 1


# #790: submit_once sends the durable insert settings submit sends, and
# refuses before the send when one is fixed at another value.
def test_submit_once_sends_the_durable_insert_settings() -> None:
    client, driver = _send_once_client(_FakePoolManager(), hook=False)
    driver.server_settings = {
        "async_insert": SimpleNamespace(readonly=False, value="1"),
        "wait_for_async_insert": SimpleNamespace(readonly=False, value="0"),
    }
    client.submit_once("INSERT INTO t VALUES (1)", "backfill-plan-c1", {"max_threads": 2})
    assert driver.command.call_args.kwargs["settings"] == {
        "async_insert": 0, "wait_for_async_insert": 1, "max_threads": 2,
        "query_id": "backfill-plan-c1",
    }
    driver.server_settings = {
        "async_insert": SimpleNamespace(readonly=False, value="0"),
        "wait_for_async_insert": SimpleNamespace(readonly=True, value="0"),
    }
    with pytest.raises(RuntimeError, match="Setting wait_for_async_insert is fixed at 0"):
        client.submit_once("INSERT INTO t VALUES (2)", "backfill-plan-c2")
    assert driver.command.call_count == 1


# #765 round 3: a backfill that stopped asks again at the transport, after
# any lazy connection setup, so no request starts once it returned.
def test_submit_once_sends_nothing_when_the_send_admission_refuses() -> None:
    pool = _FakePoolManager()
    client, driver = _send_once_client(pool)
    driver.command.side_effect = lambda statement, **_kw: pool.request("POST", "http://ch/")

    class Refuse:
        def admit(self) -> bool:
            return False

        def handed_off(self) -> None:
            raise AssertionError("nothing was sent")

    token = SEND_ADMISSION.set(Refuse())
    try:
        with pytest.raises(SendNotAdmittedError):
            client.submit_once("INSERT INTO t SELECT 1", "backfill-plan-c1")
    finally:
        SEND_ADMISSION.reset(token)

    assert pool.urlopened == []


class _Counting:
    def __init__(self) -> None:
        self.handed_off_count = 0

    def admit(self) -> bool:
        return True

    def handed_off(self) -> None:
        self.handed_off_count += 1


# #765 round 5: the hook answers for the request that enters it only. Two
# workers, and an unrelated request, share one pool here (the worst case).
def test_a_send_hands_off_only_when_its_own_request_enters_the_transport() -> None:
    pool = _FakePoolManager()
    pool.gates["http://ch/a"] = threading.Event()
    client_a, driver_a = _send_once_client(pool)
    client_b, driver_b = _send_once_client(pool, hook=False)
    driver_a.command.side_effect = lambda statement, **_kw: pool.request("POST", "http://ch/a")
    driver_b.command.side_effect = lambda statement, **_kw: pool.request("POST", "http://ch/b")
    a, b = _Counting(), _Counting()

    def send(client: ClickHouseClient, admission: _Counting, query_id: str) -> None:
        token = SEND_ADMISSION.set(admission)
        try:
            client.submit_once("INSERT INTO t SELECT 1", query_id)
        finally:
            SEND_ADMISSION.reset(token)

    worker_a = threading.Thread(target=send, args=(client_a, a, "a"))
    worker_a.start()
    time.sleep(0.05)
    # A waits before urlopen. B's INSERT and an unrelated request enter it.
    send(client_b, b, "b")
    pool.request("GET", "http://ch/unrelated")
    assert (a.handed_off_count, b.handed_off_count) == (0, 1)

    pool.gates["http://ch/a"].set()
    worker_a.join(5)
    assert (a.handed_off_count, b.handed_off_count) == (1, 1)
    assert pool.urlopened == ["http://ch/b", "http://ch/unrelated", "http://ch/a"]


# connection settings (TLS included) as the client's other drivers.
def test_submit_once_opens_its_driver_with_the_clients_tls_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    opened: list[dict[str, object]] = []
    drivers: list[MagicMock] = []

    def get_client(**kwargs: object) -> MagicMock:
        opened.append(kwargs)
        driver = MagicMock()
        driver.server_settings = {}
        driver.command.return_value = None
        drivers.append(driver)
        return driver

    monkeypatch.setattr("chkit.clickhouse.client.clickhouse_connect.get_client", get_client)
    config = ChxResolvedClickHouseConfig(
        url="https://ch.example.com:8443", username="u", password="p", database="d", secure=True
    )
    client = ClickHouseClient.connect(config)

    client.submit_once("INSERT INTO t SELECT 1", "backfill-plan-c1")

    assert len(opened) == 2
    main, submit = opened
    assert "headers" not in main
    assert "headers" not in submit
    assert "transport_settings" not in drivers[1].command.call_args.kwargs
    assert submit["secure"] is True
    assert {key: submit[key] for key in ("host", "port", "secure", "username", "password")} == {
        key: main[key] for key in ("host", "port", "secure", "username", "password")
    }


def test_native_control_uses_a_separate_bounded_session_free_request(httpx_mock: HTTPXMock) -> None:
    client, fake = _stub_client()
    httpx_mock.add_response(text='{"meta":[],"data":[{"query_id":"old-query","kill_status":"finished"}],"rows":1}')
    result = client.query_control("KILL QUERY WHERE query_id = 'old-query' SYNC", 5000, query_id="receipt-control", settings={"log_queries": 1, "query_id": "ignored", "result_overflow_mode": "break", "max_result_rows": 1, "use_query_cache": 1, "enable_reads_from_query_cache": 1, "enable_writes_to_query_cache": 1})
    assert result.rows == [{"query_id": "old-query", "kill_status": "finished"}]
    request = httpx_mock.get_request()
    assert request is not None
    assert request.url.params["database"] == "default"
    assert "default_format" not in request.url.params
    assert request.content.decode().endswith("FORMAT JSONStrings")
    assert request.url.params["query_id"] == "receipt-control"
    assert request.url.params["log_queries"] == "1"
    assert request.url.params["max_result_rows"] == "1"
    for name in ("result_overflow_mode", "group_by_overflow_mode", "set_overflow_mode", "timeout_overflow_mode", "read_overflow_mode"):
        assert request.url.params[name] == "throw"
    assert "session_id" not in request.url.params
    assert "X-DDL" not in request.headers
    assert request.content == b"KILL QUERY WHERE query_id = 'old-query' SYNC\nFORMAT JSONStrings"
    fake.query.assert_not_called()
    fake.command.assert_not_called()
    cache_settings = {"use_query_cache": 1, "enable_reads_from_query_cache": 1, "enable_writes_to_query_cache": 1}
    for name in cache_settings:
        assert request.url.params[name] == "0"
    client.query("SELECT 1", settings=cache_settings)
    fake.query.assert_called_once_with("SELECT 1", settings=cache_settings,
                                       transport_settings={"X-DDL": "1"})


def test_control_request_deadline_bounds_a_stuck_body() -> None:
    done = threading.Event()
    entered = threading.Event()

    def request(_deadline: float) -> None:
        entered.set()
        done.wait()

    started = time.monotonic()
    try:
        with pytest.raises(TimeoutError, match="Cancellation deadline expired"):
            run_control_request(request, 30)
        assert entered.is_set()
        assert time.monotonic() - started < 1
    finally:
        done.set()


def test_control_request_does_not_start_after_expiry() -> None:
    request = MagicMock()
    with pytest.raises(TimeoutError, match="Cancellation deadline expired"):
        run_control_request(request, 0)
    request.assert_not_called()


# ---------- submit ----------


def test_submit_runs_on_its_own_driver_without_a_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The submit request holds the session it is sent in until the query ends,
    so polling on the main driver's session would be locked out (TS sends it
    through a session-less client)."""
    drivers: list[tuple[MagicMock, dict[str, object]]] = []

    def fake_get_client(**kwargs: object) -> MagicMock:
        driver = MagicMock()
        driver.server_settings = {}
        drivers.append((driver, kwargs))
        return driver

    monkeypatch.setattr(clickhouse_connect, "get_client", fake_get_client)
    client = ClickHouseClient.connect(
        ChxResolvedClickHouseConfig(
            url="http://localhost:8123",
            username="default",
            password="pw",
            database="analytics",
            secure=False,
        )
    )
    assert client.submit("INSERT INTO t SELECT 1", query_id="q1", settings={"x": "1"}) == "q1"
    assert client.submit("INSERT INTO t SELECT 2", query_id="q2") == "q2"

    [(main, main_kwargs), (submit_driver, submit_kwargs)] = drivers
    main.command.assert_not_called()
    assert submit_driver.database == "analytics"
    assert submit_kwargs == {**main_kwargs, "autogenerate_session_id": False}
    assert "headers" not in main_kwargs
    assert "headers" not in submit_kwargs
    assert [call.args for call in submit_driver.command.call_args_list] == [
        ("INSERT INTO t SELECT 1",),
        ("INSERT INTO t SELECT 2",),
    ]
    assert [call.kwargs for call in submit_driver.command.call_args_list] == [
        {"settings": {"x": "1", "query_id": "q1"}},
        {"settings": {"query_id": "q2"}},
    ]
    client.close()
    main.close.assert_called_once()
    submit_driver.close.assert_called_once()
    with pytest.raises(RuntimeError, match="closed"):
        client.submit("INSERT INTO t SELECT 3", query_id="q3")
    assert submit_driver.command.call_count == 2


@pytest.mark.parametrize(
    ("driver_interval", "expected_interval"),
    [
        # The driver derives 120 s from its 300 s read timeout; TS sends 30 s.
        ("120000", "30000"),
        # A user who cannot change settings gets no interval, as in TS.
        (None, None),
    ],
)
def test_every_driver_waits_without_a_timeout_as_ts(
    monkeypatch: pytest.MonkeyPatch,
    driver_interval: str | None,
    expected_interval: str | None,
) -> None:
    """TS's client has ``request_timeout: 0``: no connect or read timeout. The
    session driver and the submit driver match it, with TS's 30 s progress
    headers."""
    drivers: list[tuple[MagicMock, dict[str, object]]] = []

    def fake_get_client(**kwargs: object) -> MagicMock:
        driver = MagicMock()
        driver.server_settings = {}
        driver.timeout = Timeout(connect=10, read=300)
        driver._progress_interval = driver_interval
        drivers.append((driver, kwargs))
        return driver

    monkeypatch.setattr(clickhouse_connect, "get_client", fake_get_client)
    client = ClickHouseClient.connect(
        ChxResolvedClickHouseConfig(
            url="http://localhost:8123",
            username="default",
            password="pw",
            database="analytics",
            secure=False,
        )
    )
    client.submit("INSERT INTO t SELECT 1", query_id="q1")

    assert len(drivers) == 2
    for driver, kwargs in drivers:
        assert kwargs["connect_timeout"] is None
        assert driver._progress_interval == expected_interval
    session, submit = drivers[0][0], drivers[1][0]
    assert (session.timeout.connect_timeout, session.timeout.read_timeout) == (None, None)
    # The submit driver bounds connecting, so a run that gives up on a submit
    # can tell a late send is excluded (#767); its response is not timed out.
    assert (submit.timeout.connect_timeout, submit.timeout.read_timeout) == (
        SUBMIT_CONNECT_TIMEOUT_SECONDS, None
    )
    client.close()


def test_submit_driver_still_opening_at_close_sends_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An interrupted async migrate closes the client while its submit thread
    may still open the submit driver: that driver is closed, never used."""
    opening = threading.Event()
    release = threading.Event()
    drivers: list[MagicMock] = []

    def fake_get_client(**kwargs: object) -> MagicMock:
        driver = MagicMock()
        driver.server_settings = {}
        drivers.append(driver)
        if kwargs.get("autogenerate_session_id") is False:
            opening.set()
            release.wait(timeout=30)
        return driver

    monkeypatch.setattr(clickhouse_connect, "get_client", fake_get_client)
    client = ClickHouseClient.connect(
        ChxResolvedClickHouseConfig(
            url="http://localhost:8123",
            username="default",
            password="",
            database="default",
            secure=False,
        )
    )
    errors: list[Exception] = []

    def submit() -> None:
        try:
            client.submit("INSERT INTO t SELECT 1", query_id="q1")
        except RuntimeError as error:
            errors.append(error)

    submitter = threading.Thread(target=submit)
    submitter.start()
    assert opening.wait(timeout=5)
    closer = threading.Thread(target=client.close)
    closer.start()
    # close() returns without waiting for the driver to open: it has no
    # connect timeout, so the wait could be unbounded (#661).
    closer.join(timeout=2)
    assert not closer.is_alive()
    assert drivers[0].close.called
    release.set()
    submitter.join(timeout=5)
    closer.join(timeout=5)

    [_main, submit_driver] = drivers
    submit_driver.command.assert_not_called()
    submit_driver.close.assert_called_once()
    assert [str(error) for error in errors] == ["ClickHouse client is closed."]


# ---------- clickhouse_error_message ----------

# clickhouse-connect's text for a server error (chkit query "SELECT throwIf(1, 'boom')").
THROW_IF_ERROR = (
    "Received ClickHouse exception, code: 395, server response: Code: 395. "
    "DB::Exception: boom: while executing 'FUNCTION throwIf(1_UInt8 :: 1, 'boom'_String :: 2) "
    "-> throwIf(1_UInt8, 'boom'_String) UInt8 : 3'. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) "
    "(for url http://localhost:8123)"
)


def test_clickhouse_error_message_is_the_server_message_as_in_ts() -> None:
    # What TS prints for the same query: the message of @clickhouse/client's
    # parseError, up to the (TYPE) marker.
    assert clickhouse_error_message(DatabaseError(THROW_IF_ERROR)) == (
        "boom: while executing 'FUNCTION throwIf(1_UInt8 :: 1, 'boom'_String :: 2) "
        "-> throwIf(1_UInt8, 'boom'_String) UInt8 : 3'. "
    )


def test_clickhouse_error_message_reads_the_innermost_cluster_exception() -> None:
    error = DatabaseError(
        "Received ClickHouse exception, code: 57, server response: Code: 57. "
        "DB::Exception: There was an error on [host:9000]: Code: 57. DB::Exception: "
        "Table db.t already exists. (TABLE_ALREADY_EXISTS) (version 26.3.1.1). "
        "(TABLE_ALREADY_EXISTS) (version 26.3.1.1) (for url http://localhost:8123)"
    )
    assert clickhouse_error_message(error) == "Table db.t already exists. "


def test_clickhouse_error_message_keeps_other_errors() -> None:
    assert clickhouse_error_message(RuntimeError(THROW_IF_ERROR)) == THROW_IF_ERROR
    assert clickhouse_error_message(DatabaseError("Connection refused")) == "Connection refused"


# ---------- format_connection_error ----------

# clickhouse-connect's text for a wrong password (abridged server blurb).
WRONG_PASSWORD_ERROR = (
    "Received ClickHouse exception, code: 194, server response: Code: 194. "
    "DB::Exception: default: Authentication failed: password is incorrect, or there is "
    "no user with such name\n\nIf you use ClickHouse Cloud, the password can be reset at "
    "https://clickhouse.cloud/\n\n. (REQUIRED_PASSWORD) (for url http://localhost:8123)"
)
CONNECTION_REFUSED_ERROR = (
    "Error HTTPConnectionPool(host='localhost', port=8199): Max retries exceeded with url: "
    "/?query_id=x (Caused by NewConnectionError(\"HTTPConnection(host='localhost', "
    "port=8199): Failed to establish a new connection: [Errno 61] Connection refused\")) "
    "executing HTTP request attempt 1 (http://localhost:8199)"
)


def test_format_connection_error_reports_a_wrong_password_as_ts() -> None:
    assert format_connection_error(
        DatabaseError(WRONG_PASSWORD_ERROR), "http://localhost:8123", "default"
    ) == (
        'Authentication failed for user "default" at http://localhost:8123. '
        "Check CLICKHOUSE_USER / CLICKHOUSE_PASSWORD."
    )


def test_format_connection_error_handles_missing_username() -> None:
    msg = format_connection_error(
        RuntimeError("Authentication failed"),
        "https://ch.example.com",
    )
    assert msg == (
        "Authentication failed for the configured user at https://ch.example.com. "
        "Check CLICKHOUSE_USER / CLICKHOUSE_PASSWORD."
    )


def test_format_connection_error_names_the_network_failure_as_ts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("CLICKHOUSE_URL", raising=False)
    assert format_connection_error(
        DatabaseError(CONNECTION_REFUSED_ERROR), "http://localhost:8199", "default"
    ) == "Could not connect to ClickHouse at http://localhost:8199 (connection refused)"


def test_format_connection_error_names_a_missing_route() -> None:
    error = DatabaseError(
        CONNECTION_REFUSED_ERROR.replace(
            "[Errno 61] Connection refused", "[Errno 101] Network is unreachable"
        )
    )
    assert format_connection_error(error, "https://ch.example.com") == (
        "Could not connect to ClickHouse at https://ch.example.com (network unreachable)"
    )


def test_format_connection_error_leaves_a_server_exception_about_another_server() -> None:
    error = DatabaseError(
        "Received ClickHouse exception, code: 1000, server response: Poco::Exception. "
        "Code: 1000, e.code() = 0, Timeout: connect timed out: 10.255.255.1:81"
    )
    assert format_connection_error(error, "http://localhost:8199") is None


def test_format_connection_error_hints_at_the_default_localhost_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("CLICKHOUSE_URL", raising=False)
    msg = format_connection_error(
        DatabaseError(CONNECTION_REFUSED_ERROR), "http://localhost:8123"
    )
    assert msg == (
        "Could not connect to ClickHouse at http://localhost:8123 (connection refused)\n"
        "  Hint: CLICKHOUSE_URL is not set — chkit fell back to the default localhost "
        "endpoint. Set CLICKHOUSE_URL to point at your ClickHouse instance."
    )
    monkeypatch.setenv("CLICKHOUSE_URL", "http://localhost:8123")
    assert "Hint" not in (
        format_connection_error(DatabaseError(CONNECTION_REFUSED_ERROR), "http://localhost:8123")
        or ""
    )


def test_format_connection_error_leaves_out_credentials_in_the_url() -> None:
    msg = format_connection_error(
        DatabaseError(WRONG_PASSWORD_ERROR), "https://lucas:s3cret@ch.example.com:8443"
    )
    assert msg is not None
    assert "s3cret" not in msg
    assert "at https://ch.example.com:8443." in msg


def test_format_connection_error_names_the_user_set_in_the_url() -> None:
    # The URL's user is the one the client signs in as, as in TS.
    msg = format_connection_error(
        DatabaseError(WRONG_PASSWORD_ERROR), "http://al%40ice:SeCrEtPw@localhost:8199", "default"
    )
    assert msg == (
        'Authentication failed for user "al@ice" at http://localhost:8199. '
        "Check CLICKHOUSE_USER / CLICKHOUSE_PASSWORD."
    )


def test_format_connection_error_ignores_other_errors() -> None:
    assert format_connection_error(DatabaseError(THROW_IF_ERROR), "http://localhost:8123") is None


# ---------- wrap_connection_error ----------


def test_wrap_connection_error_raises_a_typed_exception() -> None:
    cause = RuntimeError("Authentication failed")
    with pytest.raises(ClickHouseConnectionError, match="Authentication failed for user") as info:
        wrap_connection_error(cause, "https://ch.example.com", "lucas")
    assert info.value.__cause__ is cause


def test_wrap_connection_error_reraises_an_unrecognized_error() -> None:
    cause = DatabaseError(THROW_IF_ERROR)
    with pytest.raises(DatabaseError) as info:
        wrap_connection_error(cause, "http://localhost:8123")
    assert info.value is cause


@pytest.mark.parametrize("code", [None, "0"])
def test_native_control_accepts_zero_exception_header(
    httpx_mock: HTTPXMock, code: str | None,
) -> None:
    client, _fake = _stub_client()
    httpx_mock.add_response(text='{"meta":[],"data":[{"n":0}],"rows":1}', headers={"X-ClickHouse-Exception-Code": code} if code else {})
    assert client.query_control("SELECT 0 AS n", 1000).rows == [{"n": 0}]


# #765 round 6: submit_once's private pools never stay in clickhouse-connect's
# process-wide registry: not after close, a failed open, or a lost race.
def test_submit_once_pools_leave_the_driver_registry(monkeypatch: pytest.MonkeyPatch) -> None:
    before = len(httputil.all_managers)
    calls = {"n": 0}

    def get_client(**kwargs: object) -> MagicMock:
        calls["n"] += 1
        if kwargs.get("pool_mgr") is not None and calls["n"] == 2:
            msg = "Code: 210. NETWORK_ERROR"
            raise ConnectionError(msg)
        return MagicMock()

    monkeypatch.setattr("chkit.clickhouse.client.clickhouse_connect.get_client", get_client)
    config = ChxResolvedClickHouseConfig(
        url="http://localhost:8123", username="u", password="p", database="d", secure=False
    )
    client = ClickHouseClient.connect(config)
    with pytest.raises(Exception, match=r"NETWORK_ERROR|Could not connect"):
        client.prepare_submit_once()
    assert len(httputil.all_managers) == before
    client.prepare_submit_once()
    assert len(httputil.all_managers) == before + 1
    client.close()
    assert len(httputil.all_managers) == before


# #765 round 6: submit_once routes as the driver routes its other requests:
# an HTTPS URL falls back to HTTP_PROXY, and NO_PROXY exempts the host.
@pytest.mark.parametrize(
    ("env", "url"),
    [
        ({"HTTP_PROXY": "http://proxy.internal:3128"}, "https://ch.example.com:8443"),
        ({"HTTPS_PROXY": "http://secure-proxy.internal:3128"}, "https://ch.example.com:8443"),
        ({"HTTP_PROXY": "http://proxy.internal:3128", "NO_PROXY": "example.com"}, "https://ch.example.com:8443"),
        ({"HTTP_PROXY": "http://proxy.internal:3128"}, "http://ch.example.com:8123"),
        ({}, "https://ch.example.com:8443"),
    ],
)
def test_submit_once_routes_through_the_same_proxy_as_the_driver(
    monkeypatch: pytest.MonkeyPatch, env: dict[str, str], url: str
) -> None:


    for name in ("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    # The driver picks its pool before its connect-time queries, which stop
    # here, carrying the half-built driver out.
    class Built(Exception):  # noqa: N818 — a carrier, not an error
        def __init__(self, driver: Any) -> None:
            super().__init__()
            self.driver = driver

    def stop(self: object, *_args: object, **_kwargs: object) -> None:
        raise Built(self)

    monkeypatch.setattr(driver_client.Client, "__init__", stop)
    parsed = urlparse(url)
    with pytest.raises(Built) as built:
        HttpClient(
            interface=parsed.scheme, host=parsed.hostname, port=parsed.port, username="u",
            password="p", database="d",
        )
    driver = built.value.driver

    def route(manager: object) -> str | None:
        proxy = getattr(manager, "proxy", None)
        return None if proxy is None else str(proxy.url)

    own = _own_pool_manager(url)
    try:
        assert route(own) == route(driver.http)
    finally:
        _dispose_pool(own)


# #765 round 7: the driver's connection-expiry check can register the private
# pool again after close() dropped it; the call that ends last drops it again.
def test_a_submit_in_flight_across_close_leaves_the_pool_out_of_the_registry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The request fails once it is sent (a reset): the error path counts too.
    error = ProtocolError("remote closed")
    error.__context__ = ConnectionResetError("reset")
    pool = _FakePoolManager(error)
    client, driver = _send_once_client(pool)
    client._send_once_pool = pool
    driver.command.side_effect = lambda statement, **_kw: HttpClient._raw_request(driver, statement, {})
    common.set_setting("max_connection_age", 1)
    outcome: list[BaseException] = []

    def send() -> None:
        try:
            client.submit_once("INSERT INTO t SELECT 1", "backfill-plan-c1")
        except BaseException as caught:
            outcome.append(caught)

    in_expiry = threading.Event()
    resume = threading.Event()
    real_expiry = httpclient.check_conn_expiration

    def paused_expiry(manager: object) -> None:
        in_expiry.set()
        resume.wait(5)
        real_expiry(manager)  # registers the (expired) pool again

    monkeypatch.setattr(httpclient, "check_conn_expiration", paused_expiry)
    try:
        worker = threading.Thread(target=send)
        worker.start()
        assert in_expiry.wait(5)
        client.close()
        assert pool not in httputil.all_managers
        resume.set()
        worker.join(5)
    finally:
        common.set_setting("max_connection_age", 0)

    assert len(pool.urlopened) == 1
    assert len(outcome) == 1
    assert "cannot be resent" in str(outcome[0])
    assert pool not in httputil.all_managers


# #765 whole-branch review and Opus critic item 3: the handoff comes only once
# the whole request (request line, headers and body) is on the socket, as TS
# reports it on the request's finish, through the real urllib3 pool and
# connection against a local socket.
def test_the_handoff_follows_the_written_body(monkeypatch: pytest.MonkeyPatch) -> None:
    events: list[str] = []
    real_endheaders = HTTPConnection.endheaders
    real_send = HTTPConnection.send

    def endheaders(self: HTTPConnection, *args: Any, **kwargs: Any) -> None:
        real_endheaders(self, *args, **kwargs)
        events.append("headers written")

    def send(self: HTTPConnection, data: Any) -> None:
        real_send(self, data)
        if data == b"SELECT 1":
            events.append("body written")

    monkeypatch.setattr(HTTPConnection, "endheaders", endheaders)
    monkeypatch.setattr(HTTPConnection, "send", send)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    port = listener.getsockname()[1]

    received: list[bytes] = []

    def serve() -> None:
        conn, _ = listener.accept()
        data = b""
        while b"SELECT 1" not in data:
            data += conn.recv(4096)
        received.append(data)
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        conn.close()

    server = threading.Thread(target=serve, daemon=True)
    server.start()

    class Recording:
        def admit(self) -> bool:
            events.append("admitted")
            return True

        def handed_off(self) -> None:
            events.append("handed off")

    pool = urllib3.PoolManager()
    install_send_hook(pool)
    token = _CURRENT_SEND.set(_Send(Recording()))
    try:
        response = pool.request("POST", f"http://127.0.0.1:{port}/", body=b"SELECT 1")
    finally:
        _CURRENT_SEND.reset(token)
        listener.close()
        pool.clear()

    assert response.status == 200
    assert events == ["admitted", "headers written", "body written", "handed off"]
    # Sent with its length, not chunked: some proxies reject chunked POSTs.
    head = received[0].split(b"\r\n\r\n", 1)[0].lower()
    assert b"content-length: 8" in head
    assert b"transfer-encoding" not in head
    assert received[0].endswith(b"\r\n\r\nSELECT 1")


class _Admitting:
    def __init__(self) -> None:
        self.handed_off_count = 0

    def admit(self) -> bool:
        return True

    def handed_off(self) -> None:
        self.handed_off_count += 1


def _silent_listener() -> tuple[socket.socket, list[bytes]]:
    """Accepts one TCP connection and never answers: no TLS ServerHello."""
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    received: list[bytes] = []

    def serve() -> None:
        try:
            conn, _ = listener.accept()
        except OSError:
            return
        conn.settimeout(5)
        data = b""
        try:
            while chunk := conn.recv(4096):
                data += chunk
        except OSError:
            pass
        received.append(data)
        conn.close()

    threading.Thread(target=serve, daemon=True).start()
    return listener, received


# Opus critic, item 1: over HTTPS, the send's connections connect (TCP and
# TLS) under the connect timeout, so a TLS handshake that never completes
# ends at it, and nothing of the request is written.
def test_an_https_send_whose_handshake_never_completes_ends_at_the_connect_timeout() -> None:
    listener, received = _silent_listener()
    port = listener.getsockname()[1]
    pool = urllib3.PoolManager()
    install_send_hook(pool)
    admission = _Admitting()
    token = _CURRENT_SEND.set(_Send(admission))
    started = time.monotonic()
    try:
        with pytest.raises(urllib3.exceptions.TimeoutError) as raised:
            pool.request(
                "POST",
                f"https://127.0.0.1:{port}/",
                body=b"SELECT 1",
                timeout=Timeout(connect=0.3, read=None),
            )
    finally:
        _CURRENT_SEND.reset(token)
        elapsed = time.monotonic() - started
        pool.clear()
        listener.close()

    assert elapsed < 3
    assert "timed out" in str(raised.value).lower()
    assert admission.handed_off_count == 0
    # The HTTPS pool and connection are the send's own.
    assert pool.pool_classes_by_scheme["https"] is _SendHTTPSConnectionPool
    deadline = time.monotonic() + 5
    while not received and time.monotonic() < deadline:
        time.sleep(0.01)
    # A TLS ClientHello (record type 0x16), and nothing of the request.
    assert received
    assert received[0][:1] == b"\x16"
    assert b"SELECT 1" not in received[0]


# Opus critic, item 1: once abandoned, a send writes nothing, even when its
# connection completes afterwards.
def test_an_abandoned_send_writes_nothing_after_it_connects() -> None:
    listener, received = _silent_listener()
    port = listener.getsockname()[1]
    pool = urllib3.PoolManager()
    install_send_hook(pool)
    admission = _Admitting()
    send = _Send(admission)
    send.abandon()
    token = _CURRENT_SEND.set(send)
    try:
        with pytest.raises(SendAbandonedError):
            pool.request("POST", f"http://127.0.0.1:{port}/", body=b"SELECT 1")
    finally:
        _CURRENT_SEND.reset(token)
        pool.clear()
    deadline = time.monotonic() + 5
    while not received and time.monotonic() < deadline:
        time.sleep(0.01)
    listener.close()

    assert received == [b""]
    assert admission.handed_off_count == 0


# Opus re-review, item 3: a stalled name lookup ends at the connect timeout
# too, as TS's timer covers its lookup.
def test_a_send_whose_name_lookup_stalls_ends_at_the_connect_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_getaddrinfo = socket.getaddrinfo
    release = threading.Event()

    def getaddrinfo(host: Any, *args: Any, **kwargs: Any) -> Any:
        if host == "stalled.chkit.invalid":
            release.wait(10)
        return real_getaddrinfo(host, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", getaddrinfo)
    pool = urllib3.PoolManager()
    install_send_hook(pool)
    admission = _Admitting()
    token = _CURRENT_SEND.set(_Send(admission))
    started = time.monotonic()
    try:
        with pytest.raises(urllib3.exceptions.TimeoutError) as raised:
            pool.request(
                "POST",
                "http://stalled.chkit.invalid:8123/",
                body=b"SELECT 1",
                timeout=Timeout(connect=0.3, read=None),
            )
    finally:
        _CURRENT_SEND.reset(token)
        elapsed = time.monotonic() - started
        release.set()
        pool.clear()

    assert elapsed < 2
    assert "Resolving stalled.chkit.invalid timed out" in str(raised.value)
    assert admission.handed_off_count == 0


@pytest.mark.parametrize("body", [b"", b" \n", b'{"meta":[],"data":['])
def test_official_json_parser_rejects_missing_journal_response(body: bytes) -> None:
    client, fake = _stub_client()
    fake.raw_query.return_value = body
    with pytest.raises(ValueError, match=r"Expecting"):
        client.query("SELECT name FROM journal", {"default_format": "JSONStrings"})


def test_framed_read_accepts_genuine_zero_rows_without_precision_settings() -> None:
    client, fake = _stub_client()
    fake.raw_query.return_value = b'{"meta":[],"data":[],"rows":0}'
    assert client.query("SELECT name FROM journal", {"default_format": "JSONStrings"}).rows == []
    assert fake.raw_query.call_args.kwargs == {"settings": {}, "fmt": "JSONStrings", "transport_settings": {"X-DDL": "1"}}


def test_readonly_framed_read_uses_builtin_jsonstrings_without_changing_settings() -> None:
    client, fake = _stub_client()
    fake.raw_query.return_value = b'{"meta":[{"name":"n","type":"UInt64"}],"data":[{"n":"18446744073709551615"}],"rows":1}'
    assert client.query("SELECT n FROM journal", {"default_format": "JSONStrings"}).rows == [{"n": "18446744073709551615"}]
    assert fake.raw_query.call_args.kwargs == {"settings": {}, "fmt": "JSONStrings", "transport_settings": {"X-DDL": "1"}}


@pytest.mark.parametrize("mode", ["execute", "tracked", "query", "strings", "json"])
def test_synchronous_requests_pin_to_ddl_node_like_typescript(mode: str) -> None:
    client, driver = _stub_client()
    driver.query.return_value = SimpleNamespace(column_names=[], result_rows=[])
    driver.raw_query.return_value = b'{"meta":[],"data":[],"rows":0}'
    if mode == "execute":
        client.execute("CREATE FUNCTION f AS x -> x")
        call = driver.command.call_args
    elif mode == "tracked":
        client.execute_tracked("CREATE FUNCTION f AS x -> x", lambda: None, lambda: "tracked")
        call = driver.command.call_args
    elif mode == "query":
        client.query("SELECT * FROM system.functions")
        call = driver.query.call_args
    elif mode == "strings":
        client.query("SELECT name FROM journal", settings={"default_format": "JSONStrings"})
        call = driver.raw_query.call_args
    else:
        client.query_json("SELECT * FROM system.functions")
        call = driver.raw_query.call_args
    assert call.kwargs["transport_settings"] == {"X-DDL": "1"}


@pytest.mark.parametrize("sql", ["SELECT 1", "KILL QUERY WHERE query_id='old' ASYNC", "INSERT INTO journal SELECT 1"])
def test_control_requests_remain_unpinned_like_typescript(sql: str, httpx_mock: HTTPXMock) -> None:
    client, _driver = _stub_client()
    httpx_mock.add_response(text='{"meta":[],"data":[],"rows":0}')
    assert client.query_control(sql, 1000).rows == []
    request = httpx_mock.get_request()
    assert request is not None
    assert "X-DDL" not in request.headers
    assert "session_id" not in request.url.params


def test_status_reads_use_pinned_framed_queries(monkeypatch: pytest.MonkeyPatch) -> None:
    client, driver = _stub_client()
    driver.raw_query.return_value = b'{"meta":[],"data":[],"rows":0}'
    monkeypatch.setattr("chkit.clickhouse.client.resolve_replica_fanout", lambda *_args: None)
    assert client.query_status("own-query", running_only=True).status == "unknown"
    assert driver.raw_query.call_args.kwargs["transport_settings"] == {"X-DDL": "1"}


def test_plugin_row_reads_use_pinned_client_queries(monkeypatch: pytest.MonkeyPatch) -> None:
    client, driver = _stub_client()
    driver.query.return_value = SimpleNamespace(column_names=["name"], result_rows=[["entry"]])
    monkeypatch.setattr(ClickHouseClient, "connect", lambda _config: client)
    executor = _ThreadLocalExecutor(ChxResolvedClickHouseConfig(
        url="http://localhost:8123", username="default", password="", database="default", secure=False
    ))
    assert executor.query_rows("SELECT name FROM journal") == [{"name": "entry"}]
    assert driver.query.call_args.kwargs["transport_settings"] == {"X-DDL": "1"}
    executor.close()
