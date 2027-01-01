from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import socket
import threading
import time
import uuid
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Literal, NoReturn, Protocol, Self, TypeVar
from urllib.parse import unquote, urlparse

import clickhouse_connect  # type: ignore[import-untyped]
import httpx
from clickhouse_connect.driver import httputil  # type: ignore[import-untyped]
from clickhouse_connect.driver.exceptions import (  # type: ignore[import-untyped]
    DatabaseError,
)
from pydantic import BaseModel, ConfigDict
from urllib3 import HTTPConnectionPool, HTTPSConnectionPool, Timeout
from urllib3.connection import HTTPConnection, HTTPSConnection
from urllib3.exceptions import (
    ConnectTimeoutError,
    HTTPError,
    NameResolutionError,
    NewConnectionError,
)

from chkit.clickhouse.control import (
    STRICT_CONTROL_SETTINGS,
    remaining_control_seconds,
    run_control_request,
)
from chkit.clickhouse.replicas import all_replicas, resolve_replica_fanout
from chkit.core.jsnum import js_math_round
from chkit.core.model import ChxResolvedClickHouseConfig
from chkit.core.sql_lexer import js_trim

# Without a handler, the driver's warnings reach stderr through logging's last resort.
logging.getLogger("clickhouse_connect").addHandler(logging.NullHandler())

QueryStatusKind = Literal["running", "finished", "failed", "unknown"]

PROGRESS_INTERVAL_MS = "30000"

# An INSERT that a table's own async_insert makes asynchronous must wait for its flush.
_DURABLE_INSERT_SETTINGS: dict[str, Any] = {"async_insert": 0, "wait_for_async_insert": 1}


def _plain_setting_value(value: object) -> str:
    text = ("true" if value else "false") if isinstance(value, bool) else str(value).lower()
    return {"true": "1", "false": "0"}.get(text, text)

_EXACT_TYPE_RE = re.compile(r"\b(?:U?Int(?:64|128|256)|Decimal(?:32|64|128|256)?)\b")
_DYNAMIC_TYPE_RE = re.compile(r"\b(?:JSON|Object|Dynamic)\b")
_DBL_DIG = 15
_DECIMAL_RE = re.compile(r"(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?")

_NumberMode = Literal["number", "digits", "round_trip"]


class QueryResult(BaseModel):
    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    column_names: list[str]
    rows: list[dict[str, Any]]


class ClickHouseColumnMeta(BaseModel):
    model_config = ConfigDict(frozen=True)

    name: str
    type: str


class ClickHouseJsonQueryResult(BaseModel):
    model_config = ConfigDict(frozen=True, extra="allow")

    data: list[dict[str, Any]]
    meta: list[ClickHouseColumnMeta]
    rows: int
    statistics: dict[str, Any] | None = None
    query_id: str | None = None


class QueryStatus(BaseModel):
    model_config = ConfigDict(frozen=True)

    status: QueryStatusKind
    read_rows: int | None = None
    read_bytes: int | None = None
    written_rows: int | None = None
    written_bytes: int | None = None
    elapsed_ms: int | None = None
    duration_ms: int | None = None
    error: str | None = None
    before_start: bool = False


class ClickHouseClient:
    # Interruptible backfills require this: submit_once asks SEND_ADMISSION at its transport.
    transport_admission = True

    __slots__ = (
        "_client",
        "_closed",
        "_config",
        "_send_once_client",
        "_send_once_inflight",
        "_send_once_pool",
        "_submit_client",
        "_submit_client_lock",
    )

    def __init__(self, client: Any, config: ChxResolvedClickHouseConfig) -> None:
        self._client: Any = client
        self._config: ChxResolvedClickHouseConfig = config
        self._submit_client: Any = None
        self._submit_client_lock = threading.Lock()
        self._send_once_client: Any = None
        self._send_once_pool: Any = None
        self._send_once_inflight: dict[int, int] = {}
        self._closed = False

    @classmethod
    def connect(cls, config: ChxResolvedClickHouseConfig) -> Self:
        return cls(cls._open_driver(config), config)

    @staticmethod
    def _open_driver(config: ChxResolvedClickHouseConfig, **options: Any) -> Any:
        parsed = urlparse(config.url)
        if parsed.scheme not in ("http", "https"):
            msg = f"ClickHouse URL protocol must be either http or https. Got: {parsed.scheme}:"
            raise ValueError(msg)
        host = parsed.hostname
        if host is None:
            msg = f"Invalid ClickHouse URL (missing host): {_url_without_credentials(config.url)}"
            raise ValueError(msg)
        secure = parsed.scheme == "https"
        port = parsed.port
        if port is None:
            port = 443 if secure else 80
        username = unquote(parsed.username) if parsed.username else config.username
        password = unquote(parsed.password) if parsed.password else config.password

        # Connect without the database: ClickHouse rejects every request while it does not exist.
        try:
            client = clickhouse_connect.get_client(
                host=host,
                port=port,
                username=username,
                password=password,
                secure=secure,
                connect_timeout=None,
                **options,
            )
        except Exception as error:
            wrap_connection_error(error, config.url, config.username)
        client.database = config.database
        # clickhouse-connect refuses profile because it is not in system.settings.
        client.valid_transport_settings = {*client.valid_transport_settings, "profile"}
        _use_ts_timeouts(client)
        return client

    def open_concurrent(self) -> ClickHouseClient:
        """Has no session, since those run one query at a time. The caller closes it."""
        return ClickHouseClient(
            self._open_driver(self._config, autogenerate_session_id=False), self._config
        )

    def close(self) -> None:
        # Must not wait for a submit driver that is still opening: that has no connect timeout.
        self._closed = True
        self._client.close()
        with self._submit_client_lock:
            submit_client, self._submit_client = self._submit_client, None
            send_once_client, self._send_once_client = self._send_once_client, None
            send_once_pool, self._send_once_pool = self._send_once_pool, None
        if submit_client is not None:
            submit_client.close()
        if send_once_client is not None:
            send_once_client.close()
        if send_once_pool is not None:
            _dispose_pool(send_once_pool)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()

    @property
    def database(self) -> str:
        return self._config.database

    @property
    def query_control_cluster(self) -> str | None:
        return self._config.cluster

    def execute(self, statement: str, settings: dict[str, Any] | None = None) -> None:
        """If the configured database does not exist, the statement is retried without it."""
        self.execute_guarded(statement, lambda: None, settings)

    def _write_settings(
        self, settings: dict[str, Any] | None = None, driver: Any = None
    ) -> dict[str, Any]:
        # Last: the server applies settings in order, and the caller's profile could change these.
        own = settings or {}
        server_settings = (driver or self._client).server_settings
        mode = server_settings.get("readonly")
        if mode is not None and str(mode.value) == "1":
            return dict(own)
        sent = {key: value for key, value in own.items() if key not in _DURABLE_INSERT_SETTINGS}
        for name, default in _DURABLE_INSERT_SETTINGS.items():
            value = own.get(name, default)
            setting = server_settings.get(name)
            if setting is None:
                if name in own:
                    sent[name] = value
                continue
            if not setting.readonly:
                sent[name] = value
            elif str(setting.value) != _plain_setting_value(value):
                need = (
                    f"this write sends {name} = {value}." if name in own
                    else f"chkit writes need {name} = {value} to be stored when they return."
                )
                msg = (
                    f"Setting {name} is fixed at {setting.value} for this ClickHouse user, "
                    f"and {need}"
                )
                raise RuntimeError(msg)
        return sent

    def execute_guarded(
        self, statement: str, check: Callable[[], None], settings: dict[str, Any] | None = None
    ) -> None:
        settings = self._write_settings(settings)
        check()
        try:
            self._client.command(statement, settings=settings, transport_settings={"X-DDL": "1"})
        except DatabaseError as error:
            if not is_unknown_database_error(error):
                raise
            check()
            self._client.command(statement, settings=settings, use_database=False,
                                 transport_settings={"X-DDL": "1"})

    def execute_tracked(
        self,
        statement: str,
        check: Callable[[], None],
        before_attempt: Callable[[], str],
        settings: dict[str, Any] | None = None,
    ) -> None:
        """Each physical send gets its own id; an ambiguous send is never replayed."""
        settings = self._write_settings(settings)
        check()
        query_id = before_attempt()
        check()
        try:
            self._tracked_attempt(statement, query_id, settings, use_database=True)
        except DatabaseError as error:
            if not is_unknown_database_error(error):
                raise
            check()
            query_id = before_attempt()
            check()
            self._tracked_attempt(statement, query_id, settings, use_database=False)

    def _tracked_attempt(
        self, statement: str, query_id: str, settings: dict[str, Any] | None, *, use_database: bool
    ) -> None:
        # The driver resends after a closed connection even with query_retries=0, reusing the id.
        pool = self._client.http
        self._client.http = _SingleAttemptPool(pool)
        try:
            self._client.command(
                statement,
                settings={
                    "wait_end_of_query": 1, **(settings or {}), "query_id": query_id,
                },
                use_database=use_database,
                transport_settings={"X-DDL": "1"},
            )
        finally:
            self._client.http = pool

    def query_control(
        self, statement: str, timeout_ms: float, *, query_id: str | None = None,
        settings: dict[str, Any] | None = None,
    ) -> QueryResult:
        def request(deadline: float) -> QueryResult:
            parsed = urlparse(self._config.url)
            url = httpx.URL(scheme=parsed.scheme, host=parsed.hostname or "", port=parsed.port)
            username = unquote(parsed.username) if parsed.username else self._config.username
            password = unquote(parsed.password) if parsed.password else self._config.password
            bodyless = bool(re.match(
                r"INSERT\b|KILL\b[\s\S]*\bASYNC\s*;?$", statement.lstrip(), re.I
            ))
            with httpx.Client(transport=httpx.HTTPTransport(retries=0)) as control:
                response = control.post(
                    url,
                    auth=(username, password),
                    params={
                        "database": self._config.database,
                        **{key: str(value) for key, value in (settings or {}).items()
                           if key not in ("query_id", "default_format") and value is not None},
                        **STRICT_CONTROL_SETTINGS,
                        "wait_end_of_query": "1",
                        **({"query_id": query_id} if query_id else {}),
                    },
                    headers={"Connection": "close"},
                    content=(statement if bodyless else
                             statement.rstrip().rstrip(";") + "\nFORMAT JSONStrings"),
                    timeout=remaining_control_seconds(deadline),
                )
                if response.is_error or response.headers.get("X-ClickHouse-Exception-Code") not in (
                    None, "", "0",
                ):
                    raise DatabaseError(response.text)
                if bodyless:
                    return QueryResult(column_names=[], rows=[])
                payload = response.json()
                return QueryResult(column_names=[column["name"] for column in payload["meta"]],
                                   rows=payload["data"])

        return run_control_request(request, timeout_ms)

    def query(
        self,
        statement: str,
        settings: dict[str, Any] | None = None,
    ) -> QueryResult:
        """``None`` settings are dropped."""
        effective_settings = (
            {key: value for key, value in settings.items() if value is not None}
            if settings is not None
            else None
        )
        if effective_settings and effective_settings.get("default_format") == "JSONStrings":
            effective_settings.pop("default_format")
            payload = json.loads(
                self._client.raw_query(statement, settings=effective_settings, fmt="JSONStrings",
                                       transport_settings={"X-DDL": "1"})
            )
            return QueryResult(column_names=[column["name"] for column in payload["meta"]],
                               rows=payload["data"])
        result = self._client.query(statement, settings=effective_settings,
                                    transport_settings={"X-DDL": "1"})
        column_names: list[str] = list(result.column_names)
        rows: list[dict[str, Any]] = [
            dict(zip(column_names, row, strict=True)) for row in result.result_rows
        ]
        return QueryResult(column_names=column_names, rows=rows)

    def query_json(self, statement: str) -> ClickHouseJsonQueryResult:
        query_id = str(uuid.uuid4())
        body = self._client.raw_query(
            js_trim(statement).rstrip(";"), settings={"query_id": query_id}, fmt="JSON",
            transport_settings={"X-DDL": "1"}
        )
        return ClickHouseJsonQueryResult.model_validate(
            {**parse_json_result(body), "query_id": query_id}
        )

    def submit(
        self,
        statement: str,
        query_id: str | None = None,
        settings: dict[str, Any] | None = None,
        *,
        before_send: Callable[[], None] | None = None,
    ) -> str:
        """Blocks until the query ends; poll ``query_status`` from another thread."""
        qid = query_id or str(uuid.uuid4())
        # command() has no query_id parameter, but the driver forwards one from the settings.
        _SUBMIT_SEND.before_send = before_send
        _SUBMIT_SEND.wrote = False
        try:
            driver = self._submit_driver()
            # An asynchronous INSERT would finish while its rows are still buffered.
            sent = {**self._write_settings(settings, driver), "query_id": qid}
            driver.command(statement, settings=sent)
        except Exception as error:
            # Each request is sent once, so a failure before its first byte proves it never ran.
            if not _SUBMIT_SEND.wrote and failed_before_sending(error):
                message = format_connection_error(
                    error, self._config.url, self._config.username
                ) or str(error)
                raise SubmitNotSentError(message) from error
            raise
        finally:
            _SUBMIT_SEND.before_send = None
        return qid

    def submit_once(
        self,
        statement: str,
        query_id: str,
        settings: dict[str, Any] | None = None,
    ) -> str:
        """Sends at most once, so a write cannot run twice under one id."""
        driver = self.prepare_submit_once()
        sent = {**self._write_settings(settings, driver), "query_id": query_id}
        pool = driver.http
        with self._submit_client_lock:
            self._send_once_inflight[id(pool)] = self._send_once_inflight.get(id(pool), 0) + 1
        send = _Send(SEND_ADMISSION.get())
        token = _CURRENT_SEND.set(send)
        try:
            driver.command(statement, settings=sent)
        except SendNotAdmittedError:
            raise
        except Exception as error:
            if send.sent and not send.handed_off and _timed_out(error):
                raise SendConnectTimeoutError(_connect_timeout_message()) from error
            raise
        finally:
            _CURRENT_SEND.reset(token)
            with self._submit_client_lock:
                left = self._send_once_inflight[id(pool)] - 1
                if left:
                    self._send_once_inflight[id(pool)] = left
                else:
                    del self._send_once_inflight[id(pool)]
                # The driver's connection-expiry check can register the pool again after close().
                if not left and self._closed:
                    httputil.all_managers.pop(pool, None)
        return query_id

    def prepare_submit_once(self) -> Any:
        with self._submit_client_lock:
            client = self._send_once_client
        if client is None and not self._closed:
            pool = _own_pool_manager(self._config.url)
            try:
                opened = self._open_driver(
                    self._config, autogenerate_session_id=False, pool_mgr=pool
                )
            except BaseException:
                _dispose_pool(pool)
                raise
            opened.timeout = Timeout(connect=SEND_CONNECT_TIMEOUT_MS / 1000, read=None)
            with self._submit_client_lock:
                if self._send_once_client is None and not self._closed:
                    self._send_once_client = opened
                    self._send_once_pool = pool
                client = self._send_once_client
            if client is not opened:
                opened.close()
                _dispose_pool(pool)
        if self._closed or client is None:
            msg = "ClickHouse client is closed."
            raise RuntimeError(msg)
        return client

    def _submit_driver(self) -> Any:
        with self._submit_client_lock:
            submit_client = self._submit_client
        if submit_client is None and not self._closed:
            # Opened outside the lock, so close() does not wait for it.
            opened = self._open_driver(self._config, autogenerate_session_id=False)
            # The id names this attempt alone, so the driver must not send it again.
            opened.timeout = Timeout(connect=SUBMIT_CONNECT_TIMEOUT_SECONDS, read=None)
            opened.http.pool_classes_by_scheme = {
                "http": _GuardedHTTPConnectionPool,
                "https": _GuardedHTTPSConnectionPool,
            }
            opened.http.clear()
            opened.http = _NoReplayPool(opened.http)
            with self._submit_client_lock:
                if self._submit_client is None and not self._closed:
                    self._submit_client = opened
                submit_client = self._submit_client
            if submit_client is not opened:
                opened.close()
        # close() may have run while the driver opened.
        if self._closed or submit_client is None:
            msg = "ClickHouse client is closed."
            raise RuntimeError(msg)
        return submit_client

    def insert(
        self,
        table: str,
        values: list[list[Any]] | list[dict[str, Any]],
        *,
        column_names: list[str] | None = None,
        database: str | None = None,
    ) -> None:
        """Dict rows take their columns from the first row; list rows need ``column_names``."""
        if not values:
            return
        cols = column_names
        rows: list[list[Any]] | list[dict[str, Any]] = values
        if cols is None and isinstance(values[0], dict):
            cols = list(values[0].keys())
            rows = [[row.get(col) for col in cols] for row in values]
        elif cols is None:
            msg = "insert() requires column_names when values is a list of lists."
            raise ValueError(msg)
        self._client.insert(
            table, rows, column_names=cols, database=database, settings=self._write_settings()
        )


    def query_status(
        self,
        query_id: str,
        *,
        after_time: str | None = None,
        every_replica: bool = False,
        running_only: bool = False,
        include_before_start: bool = False,
    ) -> QueryStatus:
        """Unreadable replicas are skipped unless ``every_replica`` is set."""
        fanout = resolve_replica_fanout(self, self._config.cluster)

        def source(table: str) -> str:
            return all_replicas(fanout, table) if fanout else table

        read_settings = {
            "skip_unavailable_shards": 0 if every_replica else 1, "default_format": "JSONStrings"
        }
        running_sql = (
            "SELECT read_rows, read_bytes, written_rows, written_bytes, elapsed "
            f"FROM {source('system.processes')} "
            f"WHERE user = currentUser() AND query_id = '{query_id}'"
        )
        running = self.query(running_sql, settings=read_settings)
        if running.rows:
            row = running.rows[0]
            return QueryStatus(
                status="running",
                read_rows=_safe_int(row.get("read_rows")),
                read_bytes=_safe_int(row.get("read_bytes")),
                written_rows=_safe_int(row.get("written_rows")),
                written_bytes=_safe_int(row.get("written_bytes")),
                elapsed_ms=_safe_round_ms(row.get("elapsed")),
            )
        if running_only:
            return QueryStatus(status="unknown")

        after = after_time or "1970-01-01 00:00:00"
        # A day of slack covers session time zones; toDate32 as a Date before 1970 wraps around.
        types = (
            "'QueryFinish', 'ExceptionWhileProcessing', 'ExceptionBeforeStart'"
            if include_before_start
            else "'QueryFinish', 'ExceptionWhileProcessing'"
        )
        # A rejected duplicate logs ExceptionBeforeStart early, which must not hide the QueryFinish.
        log_sql = (
            "SELECT type, written_rows, written_bytes, query_duration_ms, exception, "
            "exception_code, toString(serverUUID()) AS server, "
            "toString(event_time_microseconds) AS event_at "
            f"FROM {source('system.query_log')} "
            f"WHERE user = currentUser() AND query_id = '{query_id}' "
            f"AND type IN ({types}) "
            "AND is_initial_query = 1 "
            f"AND query_start_time >= parseDateTimeBestEffort('{after}') "
            f"AND event_date >= toDate32(parseDateTimeBestEffort('{after}')) - 1 "
            "ORDER BY event_time DESC"
            f"{'' if include_before_start else ' LIMIT 1'}"
        )
        log = self.query(log_sql, settings=read_settings)
        return query_log_outcome(log.rows)

    def list_databases(self) -> list[str]:
        result = self.query("SHOW DATABASES")
        return [str(row["name"]) for row in result.rows]

    def list_tables(self, database: str) -> list[str]:
        result = self.query(f"SHOW TABLES FROM {database}")
        return [str(row["name"]) for row in result.rows]

    def list_schema_objects(self) -> Any:
        # Imported here to avoid an import cycle with introspect.
        from chkit.clickhouse.introspect import (  # noqa: PLC0415
            list_schema_objects,
        )

        return list_schema_objects(self)

    def list_table_details(self, databases: list[str]) -> Any:
        from chkit.clickhouse.introspect import (  # noqa: PLC0415
            list_table_details,
        )

        return list_table_details(self, databases)


class SendAdmission(Protocol):
    # A caller that stops must wait until every admitted send was handed off or abandoned.
    def admit(self) -> bool: ...

    def handed_off(self) -> None: ...


# Without it, a connection that never completes would block a backfill's interrupt.
SEND_CONNECT_TIMEOUT_MS = 10_000


class SendConnectTimeoutError(RuntimeError):
    pass


class SendAbandonedError(RuntimeError):
    pass


def _connect_timeout_message() -> str:
    return (
        f"The request could not connect and be written within {SEND_CONNECT_TIMEOUT_MS} ms "
        "(name lookup, TCP connect, TLS handshake and the request itself), so it was destroyed. "
        "It may have reached the server."
    )


def _timed_out(error: BaseException) -> bool:
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, TimeoutError) or type(current).__name__.endswith("TimeoutError"):
            return True
        if any(isinstance(arg, BaseException) and _timed_out(arg) for arg in current.args):
            return True
        current = current.__cause__ or current.__context__
    return False


SEND_ADMISSION: ContextVar[SendAdmission | None] = ContextVar(
    "chkit_send_admission", default=None
)


class SendNotAdmittedError(RuntimeError):
    pass


@dataclass
class _Send:
    admission: SendAdmission | None
    sent: bool = False
    handed_off: bool = False
    abandoned: bool = False
    conn: Any = None
    lock: threading.Lock = field(default_factory=threading.Lock)

    def writing(self, conn: Any) -> None:
        # Must run before the first write: abandon() only shuts down a registered socket.
        with self.lock:
            if self.abandoned:
                raise SendAbandonedError(_ABANDONED_MESSAGE)
            self.conn = conn

    def abandon(self) -> None:
        with self.lock:
            self.abandoned = True
            conn = self.conn
        sock = getattr(conn, "sock", None)
        if sock is not None:
            # SSLSocket's own shutdown would also drop its TLS state under the writing thread.
            with contextlib.suppress(OSError):
                socket.socket.shutdown(sock, socket.SHUT_RDWR)


_ABANDONED_MESSAGE = (
    "The request was abandoned before it was written: its caller stopped waiting for it. "
    "It may have reached the server."
)


_CURRENT_SEND: ContextVar[_Send | None] = ContextVar("chkit_current_send", default=None)


def _own_pool_manager(url: str) -> Any:
    parsed = urlparse(url)
    scheme = parsed.scheme
    host = parsed.hostname or ""
    port = parsed.port or (443 if scheme == "https" else 80)
    https_proxy = httputil.check_env_proxy("https", host, port) if scheme == "https" else None
    http_proxy = None if https_proxy else httputil.check_env_proxy("http", host, port)
    if https_proxy:
        pool = httputil.get_pool_manager(https_proxy=https_proxy)
    elif http_proxy:
        pool = httputil.get_pool_manager(http_proxy=http_proxy)
    else:
        pool = httputil.get_pool_manager()
    install_send_hook(pool)
    return pool


def _dispose_pool(pool: Any) -> None:
    # clickhouse-connect's process-wide registry would keep the pool alive.
    pool.clear()
    httputil.all_managers.pop(pool, None)


def _body_after_handoff(kwargs: dict[str, Any], send: _Send) -> dict[str, Any]:
    # Content-Length is set because some proxies reject chunked POSTs.
    body = kwargs.get("body")
    data = body.encode() if isinstance(body, str) else (body or b"")
    admission = send.admission

    def chunks() -> Any:
        if data:
            yield data
        send.handed_off = True
        if admission is not None:
            admission.handed_off()

    headers = {
        **{key: value for key, value in (kwargs.get("headers") or {}).items()
           if key.lower() not in {"content-length", "transfer-encoding"}},
        "Content-Length": str(len(data)),
    }
    return {**kwargs, "body": chunks(), "headers": headers}


def install_send_hook(pool: Any) -> None:
    original = pool.urlopen

    def urlopen(method: str, url: str, *args: Any, **kwargs: Any) -> Any:
        send = _CURRENT_SEND.get()
        if send is None:
            return original(method, url, *args, **kwargs)
        if send.sent:
            msg = "A backfill chunk's request cannot be resent after a connection failure"
            raise RuntimeError(msg)
        if send.admission is not None and not send.admission.admit():
            msg = "The request was not sent: its caller stopped"
            raise SendNotAdmittedError(msg)
        attach = getattr(send.admission, "attach", None)
        if callable(attach):
            attach(send.abandon)
        send.sent = True
        admission = send.admission
        if admission is not None:
            kwargs = _body_after_handoff(kwargs, send)
        return original(method, url, *args, **{**kwargs, "retries": False})

    pool.urlopen = urlopen
    pool.pool_classes_by_scheme = {
        "http": _SendHTTPConnectionPool,
        "https": _SendHTTPSConnectionPool,
    }


class _SendConnectionMixin:
    # Plain HTTP otherwise connects inside its first write, where abandon() finds no socket.
    def _new_conn(self) -> socket.socket:
        # getaddrinfo cannot time out, so it runs on a daemon thread.
        conn: Any = self
        new_conn: Callable[[], socket.socket] = super()._new_conn  # type: ignore[misc]
        timeout = conn.timeout
        if _CURRENT_SEND.get() is None or not isinstance(timeout, (int, float)):
            return new_conn()
        deadline = time.monotonic() + timeout
        host = conn._dns_host
        addresses = _resolve_within(host, conn.port, timeout)
        last: BaseException | None = None
        for address in addresses:
            left = deadline - time.monotonic()
            if left <= 0:
                break
            conn._dns_host = address
            conn.timeout = left
            try:
                return new_conn()
            except NewConnectionError as error:
                last = error
            finally:
                conn._dns_host = host
                conn.timeout = timeout
        if last is not None:
            raise last
        msg = f"Connection to {host} timed out. (connect timeout={timeout})"
        raise ConnectTimeoutError(self, msg)

    def request(self, method: str, url: str, *args: Any, **kwargs: Any) -> None:
        send = _CURRENT_SEND.get()
        if send is not None and send.admission is not None:
            if getattr(self, "sock", None) is None:
                self.connect()  # type: ignore[attr-defined]
            send.writing(self)
        super().request(method, url, *args, **kwargs)  # type: ignore[misc]


def _resolve_within(host: str, port: int, timeout: float) -> list[str]:
    outcome: list[tuple[bool, object]] = []
    done = threading.Event()

    def resolve() -> None:
        try:
            infos = socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)
            outcome.append((True, [str(info[4][0]) for info in infos]))
        except BaseException as error:
            outcome.append((False, error))
        done.set()

    threading.Thread(target=resolve, name="chkit-send-resolve", daemon=True).start()
    if not done.wait(timeout):
        msg = f"Resolving {host} timed out. (connect timeout={timeout})"
        raise ConnectTimeoutError(None, msg)
    ok, value = outcome[0]
    if not ok:
        error = value if isinstance(value, BaseException) else RuntimeError(str(value))
        raise NameResolutionError(host, None, error)  # type: ignore[arg-type]
    return list(dict.fromkeys(value))  # type: ignore[call-overload]


class _SendHTTPConnection(_SendConnectionMixin, HTTPConnection):
    pass


class _SendHTTPSConnection(_SendConnectionMixin, HTTPSConnection):
    pass


class _SendHTTPConnectionPool(HTTPConnectionPool):
    ConnectionCls = _SendHTTPConnection


class _SendHTTPSConnectionPool(HTTPSConnectionPool):
    ConnectionCls = _SendHTTPSConnection


class _SingleAttemptPool:
    def __init__(self, pool: Any) -> None:
        self._pool = pool
        self._sent = False

    def __getattr__(self, name: str) -> Any:
        return getattr(self._pool, name)

    def request(self, *args: Any, **kwargs: Any) -> Any:
        if self._sent:
            msg = "A tracked migration request cannot be replayed after a connection failure"
            raise RuntimeError(msg)
        self._sent = True
        return self._pool.request(*args, **{**kwargs, "retries": False})


_SAME_ID_RUNNING = 216


def query_log_outcome(rows: list[dict[str, Any]]) -> QueryStatus:
    # Two terminal entries mean the request ran twice, so its writes may be partly applied.
    # A cluster can list one node twice, which is not a second run.
    entries = {
        (row.get("server"), row.get("type"), row.get("event_at"), row.get("exception"))
        for row in rows
        if not _is_same_id_running(row)
    }
    if len(entries) > 1:
        return QueryStatus(status="unknown")
    finished = next((row for row in rows if str(row.get("type")) == "QueryFinish"), None)
    if finished is not None:
        return QueryStatus(
            status="finished",
            written_rows=_safe_int(finished.get("written_rows")),
            written_bytes=_safe_int(finished.get("written_bytes")),
            duration_ms=_safe_int(finished.get("query_duration_ms")),
        )
    failed = next(
        (row for row in rows if str(row.get("type")) == "ExceptionWhileProcessing"), None
    ) or next(
        (
            row
            for row in rows
            if str(row.get("type")) == "ExceptionBeforeStart" and not _is_same_id_running(row)
        ),
        None,
    )
    if failed is None:
        return QueryStatus(status="unknown")
    return QueryStatus(
        status="failed",
        duration_ms=_safe_int(failed.get("query_duration_ms")),
        error=str(failed.get("exception") or "") or None,
        before_start=str(failed.get("type")) == "ExceptionBeforeStart",
    )


def _is_same_id_running(row: dict[str, Any]) -> bool:
    return _safe_int(row.get("exception_code")) == _SAME_ID_RUNNING or (
        "QUERY_WITH_SAME_ID_IS_ALREADY_RUNNING" in str(row.get("exception") or "")
    )


# Per thread, because concurrent submits share the driver.
_SUBMIT_SEND = threading.local()


class SubmitNotSentError(RuntimeError):
    pass


def failed_before_sending(error: BaseException) -> bool:
    # Only a failed connect or lookup proves this; the server may have read a request it reset.
    seen: set[int] = set()
    pending: list[BaseException | None] = [error]
    while pending:
        current = pending.pop()
        if current is None or id(current) in seen:
            continue
        seen.add(id(current))
        if isinstance(current, NameResolutionError):
            return True
        if isinstance(current, NewConnectionError) and isinstance(
            current.__cause__, ConnectionRefusedError
        ):
            return True
        pending += [current.__cause__, current.__context__]
    return False

_T = TypeVar("_T")


class _NoReplayPool:
    # The driver replays a request after a reset even with query_retries=0: a double apply.
    def __init__(self, pool: Any) -> None:
        self._pool = pool

    def __getattr__(self, name: str) -> Any:
        return getattr(self._pool, name)

    def request(self, *args: Any, **kwargs: Any) -> Any:
        before_send = getattr(_SUBMIT_SEND, "before_send", None)
        if before_send is not None:
            before_send()
        try:
            return self._pool.request(*args, **{**kwargs, "retries": False})
        except HTTPError as error:
            if isinstance(error.__context__, ConnectionResetError):
                msg = f"The connection was reset after the request was sent ({error})"
                raise ConnectionError(msg) from error
            raise


# Bounds how long a caller that gave up waits to know that nothing was sent.
SUBMIT_CONNECT_TIMEOUT_SECONDS = 10.0
SUBMIT_WRITE_TIMEOUT_SECONDS = 30.0


def guard_begin_write(guard: Any) -> None:
    # Holds the run's give-up until the write ends, so a request is written whole or never started.
    begin = getattr(guard, "begin_write", None)
    if begin is not None:
        begin()


def guard_end_write(guard: Any) -> None:
    end = getattr(guard, "end_write", None)
    if end is not None:
        end()


class _GuardedSend:
    _guard: Any = None
    _writing: Any = None
    _timeout_before: Any = None

    def request(self, *args: Any, **kwargs: Any) -> None:
        self._guard = getattr(_SUBMIT_SEND, "before_send", None)
        try:
            super().request(*args, **kwargs)  # type: ignore[misc]
        finally:
            self._guard = None
            writing, self._writing = self._writing, None
            if writing is not None:
                if self.sock is not None:  # type: ignore[attr-defined]
                    self.sock.settimeout(self._timeout_before)  # type: ignore[attr-defined]
                guard_end_write(writing)

    def send(self, data: Any) -> None:
        guard, self._guard = self._guard, None
        # Connected before any write, so a refused connect writes nothing.
        if self.sock is None:  # type: ignore[attr-defined]
            self.connect()  # type: ignore[attr-defined]
        if guard is not None:
            try:
                guard_begin_write(guard)
            except BaseException:
                self.close()  # type: ignore[attr-defined]
                raise
            self._writing = guard
            self._timeout_before = self.sock.gettimeout()  # type: ignore[attr-defined]
            self.sock.settimeout(SUBMIT_WRITE_TIMEOUT_SECONDS)  # type: ignore[attr-defined]
        # Every write counts, a proxy's CONNECT included.
        _SUBMIT_SEND.wrote = True
        super().send(data)  # type: ignore[misc]


class _GuardedHTTPConnection(_GuardedSend, HTTPConnection):
    pass


class _GuardedHTTPSConnection(_GuardedSend, HTTPSConnection):
    pass


class _GuardedHTTPConnectionPool(HTTPConnectionPool):
    ConnectionCls = _GuardedHTTPConnection


class _GuardedHTTPSConnectionPool(HTTPSConnectionPool):
    ConnectionCls = _GuardedHTTPSConnection


def _use_ts_timeouts(client: Any) -> None:
    # The driver rejects send_receive_timeout=None, so the timeouts are set after it opened.
    client.timeout = Timeout(connect=None, read=None)
    if client._progress_interval is not None:
        client._progress_interval = PROGRESS_INTERVAL_MS


def _safe_int(value: object) -> int | None:  # noqa: PLR0911
    if value is None:
        return None
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str):
        try:
            return int(value)
        except ValueError:
            try:
                return int(float(value))
            except ValueError:
                return None
    return None


def _safe_round_ms(value: object) -> int | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return int(js_math_round(float(value) * 1000))
    if isinstance(value, str):
        try:
            return int(js_math_round(float(value) * 1000))
        except ValueError:
            return None
    return None


class ClickHouseConnectionError(RuntimeError):
    pass


class _JsonInt(str):
    pass


class _JsonFloat(str):
    pass


def parse_json_result(body: str | bytes) -> dict[str, Any]:
    # ClickHouse's quoting settings would do this, but a readonly = 1 user cannot send them.
    if not body.strip():
        return {"data": [], "meta": [], "rows": 0}
    parsed: dict[str, Any] = json.loads(body, parse_int=_JsonInt, parse_float=_JsonFloat)
    modes = {
        column["name"]: _number_mode(column["type"]) for column in parsed.get("meta", [])
    }

    def restore_row(row: Any) -> Any:
        if not isinstance(row, dict):
            return _restore(row, "number")
        return {name: _restore(cell, modes.get(name, "number")) for name, cell in row.items()}

    def restore_entry(key: str, value: Any) -> Any:
        if key == "data":
            return [restore_row(row) for row in value]
        if key == "totals":
            return restore_row(value)
        if key == "extremes" and isinstance(value, dict):
            return {bound: restore_row(row) for bound, row in value.items()}
        return _restore(value, "number")

    return {key: restore_entry(key, value) for key, value in parsed.items()}


def _number_mode(column_type: str) -> _NumberMode:
    if _DYNAMIC_TYPE_RE.search(column_type):
        return "round_trip"
    return "digits" if _EXACT_TYPE_RE.search(column_type) else "number"


def _restore(value: Any, mode: _NumberMode) -> Any:
    if isinstance(value, (_JsonInt, _JsonFloat)):
        number = int(value) if isinstance(value, _JsonInt) else float(value)
        if mode == "number":
            return number
        if mode == "digits" or not _float_keeps_digits(value):
            return str(value)
        return number
    if isinstance(value, list):
        return [_restore(item, mode) for item in value]
    if isinstance(value, dict):
        return {key: _restore(item, mode) for key, item in value.items()}
    return value


def _float_keeps_digits(text: str) -> bool:
    if len(text) <= _DBL_DIG:
        return True
    return _canonical_decimal(text) == _canonical_decimal(repr(float(text)))


def _canonical_decimal(text: str) -> str:
    match = _DECIMAL_RE.fullmatch(text)
    if match is None:
        return text
    sign, integer = match.group(1), match.group(2)
    fraction, exponent = match.group(3) or "", match.group(4) or "0"
    digits = integer + fraction
    first = next((index for index, digit in enumerate(digits) if digit != "0"), -1)
    if first == -1:
        return "0"
    return f"{sign}{digits[first:].rstrip('0')}e{len(integer) - first + int(exponent)}"


def is_unknown_database_error(error: BaseException) -> bool:
    # clickhouse-connect exposes the error code only in the message.
    text = str(error)
    return "Code: 81" in text or "UNKNOWN_DATABASE" in text


_CLICKHOUSE_CODE_RE = re.compile(r"\bcode: (\d+)", re.IGNORECASE)
_AUTH_ERROR_CODES = frozenset({"194", "516"})


def clickhouse_error_code(error: BaseException) -> str | None:
    if not isinstance(error, DatabaseError):
        return None
    match = _CLICKHOUSE_CODE_RE.search(str(error))
    if match is None or match.group(1) in _AUTH_ERROR_CODES:
        return None
    return match.group(1)


_CLICKHOUSE_ERROR_RE = re.compile(
    r"(Code|Error): (?P<code>\d+).*Exception: (?P<message>.+?)"
    r"\((?P<type>(?=[A-Z0-9_]*[A-Z]{3})[A-Z0-9_]+)\)",
    re.DOTALL,
)


def clickhouse_error_message(error: BaseException) -> str:
    text = str(error)
    if isinstance(error, DatabaseError):
        match = _CLICKHOUSE_ERROR_RE.search(text)
        if match is not None:
            return match.group("message")
    return text


_NETWORK_ERROR_PATTERNS = (
    (
        re.compile(
            r"ENOTFOUND|getaddrinfo|EAI_AGAIN|Was there a typo|Failed to resolve"
            r"|Name or service not known|nodename nor servname",
            re.IGNORECASE,
        ),
        "host not found",
    ),
    (re.compile(r"ECONNREFUSED|Connection refused", re.IGNORECASE), "connection refused"),
    (re.compile(r"ETIMEDOUT|timed out", re.IGNORECASE), "connection timed out"),
    (re.compile(r"ECONNRESET|Connection reset", re.IGNORECASE), "connection reset"),
    (re.compile(r"EHOSTUNREACH|No route to host", re.IGNORECASE), "host unreachable"),
    (re.compile(r"ENETUNREACH|Network is unreachable", re.IGNORECASE), "network unreachable"),
)
_LOCALHOST_DEFAULT_URL_RE = re.compile(r"^https?://(localhost|127\.0\.0\.1):8123/?$")


def _is_auth_error(text: str) -> bool:
    match = _CLICKHOUSE_CODE_RE.search(text)
    if match is not None and match.group(1) in _AUTH_ERROR_CODES:
        return True
    if "REQUIRED_PASSWORD" in text or "AUTHENTICATION_FAILED" in text:
        return True
    return re.search(r"authentication failed", text, re.IGNORECASE) is not None


def _url_without_credentials(url: str) -> str:
    parsed = urlparse(url)
    if "@" not in parsed.netloc:
        return url
    return parsed._replace(netloc=parsed.netloc.rpartition("@")[2]).geturl()


def format_connection_error(
    error: BaseException, url: str, username: str | None = None
) -> str | None:
    text = str(error)
    shown_url = _url_without_credentials(url)
    if _is_auth_error(text):
        user = unquote(urlparse(url).username or "") or username
        who = f'user "{user}"' if user else "the configured user"
        return (
            f"Authentication failed for {who} at {shown_url}. "
            "Check CLICKHOUSE_USER / CLICKHOUSE_PASSWORD."
        )
    # A ClickHouse exception can say "timed out" of a server it reads from.
    if _CLICKHOUSE_CODE_RE.search(text):
        return None
    label = next(
        (label for pattern, label in _NETWORK_ERROR_PATTERNS if pattern.search(text)), None
    )
    if label is None:
        return None
    hint = (
        "\n  Hint: CLICKHOUSE_URL is not set — chkit fell back to the default localhost "
        "endpoint. Set CLICKHOUSE_URL to point at your ClickHouse instance."
        if _LOCALHOST_DEFAULT_URL_RE.match(url) and not os.environ.get("CLICKHOUSE_URL")
        else ""
    )
    return f"Could not connect to ClickHouse at {shown_url} ({label}){hint}"


def wrap_connection_error(
    error: BaseException, url: str, username: str | None = None
) -> NoReturn:
    message = format_connection_error(error, url, username)
    if message is None:
        raise error
    raise ClickHouseConnectionError(message) from error
