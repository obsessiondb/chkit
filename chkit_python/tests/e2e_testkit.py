from __future__ import annotations

import base64
import json
import os
import random
import secrets
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal, Protocol, TypeVar
from urllib.parse import urlencode, urlparse

from chkit.clickhouse.replicas import (
    all_replicas,
    resolve_replica_fanout_or_raise,
    string_literal,
)

T = TypeVar("T")


@dataclass(frozen=True)
class LiveEnv:
    clickhouse_url: str
    clickhouse_user: str
    clickhouse_password: str
    clickhouse_database: str


_LOCAL_STACK_PORT = (os.environ.get("CHKIT_TEST_PORT") or "").strip() or "8123"
LOCAL_STACK_ENV = LiveEnv(
    clickhouse_url=f"http://localhost:{_LOCAL_STACK_PORT}",
    clickhouse_user="default",
    clickhouse_password="chkit-ci",
    clickhouse_database="default",
)


def get_required_env() -> LiveEnv:
    host = (os.environ.get("CLICKHOUSE_HOST") or "").strip()
    url = (os.environ.get("CLICKHOUSE_URL") or "").strip()
    if not url and host:
        url = f"https://{host}"
    user = (os.environ.get("CLICKHOUSE_USER") or "").strip() or "default"
    password = (os.environ.get("CLICKHOUSE_PASSWORD") or "").strip()
    database = (os.environ.get("CLICKHOUSE_DB") or "").strip() or "default"

    if not url:
        msg = "Missing CLICKHOUSE_URL or CLICKHOUSE_HOST"
        raise RuntimeError(msg)
    if not password:
        msg = "Missing CLICKHOUSE_PASSWORD"
        raise RuntimeError(msg)

    return LiveEnv(
        clickhouse_url=url,
        clickhouse_user=user,
        clickhouse_password=password,
        clickhouse_database=database,
    )


def resolve_live_env() -> LiveEnv:
    # An inherited CLICKHOUSE_HOST alone must never redirect a test.
    if os.environ.get("CHKIT_E2E_TARGET") != "obsessiondb":
        return LOCAL_STACK_ENV
    return get_required_env()


def live_env_to_client_kwargs(env: LiveEnv) -> dict[str, Any]:
    parsed = urlparse(env.clickhouse_url)
    host_only = parsed.hostname or "localhost"
    secure = parsed.scheme == "https"
    port = parsed.port if parsed.port is not None else (443 if secure else 80)
    return {
        "host": host_only,
        "port": port,
        "secure": secure,
        "username": env.clickhouse_user,
        "password": env.clickhouse_password,
        "database": env.clickhouse_database,
    }


def quote_ident(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace("`", "\\`")
    return f"`{escaped}`"


def create_database(client: Any, database: str, *, timeout: float = 30.0) -> None:
    # A statement on a replica that does not list the database yet fails with UNKNOWN_DATABASE.
    # A name dropped just before must be gone everywhere, or its old entry would count.
    fanout = resolve_replica_fanout_or_raise(client)
    source = all_replicas(fanout, "system.databases") if fanout else "system.databases"
    sql = f"SELECT count(DISTINCT hostName()) AS listed FROM {source} WHERE name = {string_literal(database)}"

    def wait_for_replicas(want: int) -> None:
        listed = poll_until(
            lambda: int(client.query(sql).rows[0]["listed"]), lambda count: count == want, timeout=timeout
        )
        if listed != want:
            msg = f"database {database} is listed on {listed} replicas instead of {want}"
            raise AssertionError(msg)

    wait_for_replicas(0)
    client.execute(f"CREATE DATABASE {quote_ident(database)}")
    wait_for_replicas(fanout.replicas if fanout else 1)


def drop_database(
    client: Any, database: str, *, timeout: float = 30.0, interval: float = 0.5
) -> None:
    # DROP DATABASE fails when the replica applies an earlier CREATE during the drop.
    run = client.execute if hasattr(client, "execute") else client.command
    deadline = time.monotonic() + timeout
    while True:
        try:
            run(f"DROP DATABASE IF EXISTS {quote_ident(database)} SYNC")
            return
        except Exception as error:
            if time.monotonic() >= deadline or "DATABASE_NOT_EMPTY" not in str(error):
                raise
        time.sleep(interval)


def _random_suffix() -> str:
    return secrets.token_hex(4)


def create_run_tag() -> str:
    return f"{os.getpid()}_{int(time.time() * 1000)}_{_random_suffix()}"


def create_prefix(label: str = "test") -> str:
    # scripts/with-test-database.ts drops the databases that start with this prefix.
    prefix = f"chkit_e2e_{label}_{int(time.time() * 1000)}_{_random_suffix()}_"
    recorded = os.environ.get("CHKIT_TEST_PREFIX_FILE")
    if recorded:
        with open(recorded, "a", encoding="utf-8") as file:
            file.write(f"{prefix}\n")
    return prefix


def create_journal_table_name(label: str) -> str:
    # The TS and Python suites share a server, labels and GITHUB_RUN_ID.
    run_tag = (os.environ.get("GITHUB_RUN_ID") or "").strip() or str(int(time.time() * 1000))
    return f"_chkit_migrations_{label}_{run_tag}_{_random_suffix()}"


def poll_until(
    read: Callable[[], T],
    predicate: Callable[[T], bool],
    *,
    timeout: float = 30.0,
    interval: float = 0.5,
) -> T:
    # Put the whole observation inside ``read``: each attempt may land on a different replica.
    deadline = time.monotonic() + timeout
    while True:
        try:
            value = read()
        except Exception:
            if time.monotonic() >= deadline:
                raise
            time.sleep(interval)
            continue
        if predicate(value) or time.monotonic() >= deadline:
            return value
        time.sleep(interval)


# A replica that has not applied an earlier DDL answers these and changes nothing.
_NOT_YET_VISIBLE_ERRORS = ("UNKNOWN_TABLE", "UNKNOWN_DATABASE")


def run_once_visible(run: Callable[[], T], *, timeout: float = 30.0, interval: float = 0.5) -> T:
    deadline = time.monotonic() + timeout
    while True:
        try:
            return run()
        except Exception as error:
            if time.monotonic() >= deadline or not any(
                code in str(error) for code in _NOT_YET_VISIBLE_ERRORS
            ):
                raise
        time.sleep(interval)


def wait_for_table_on_every_replica(
    client: Any,
    database: str,
    table: str,
    *,
    timeout: float = 30.0,
    cluster: str | None = None,
) -> None:
    # wait_for_table sees one replica per attempt; the next request can land on another.
    _wait_for_table_listing(
        client, database, table, want="present", timeout=timeout, cluster=cluster
    )


def wait_for_table_absent_on_every_replica(
    client: Any,
    database: str,
    table: str,
    *,
    timeout: float = 30.0,
    cluster: str | None = None,
) -> None:
    _wait_for_table_listing(
        client, database, table, want="absent", timeout=timeout, cluster=cluster
    )


def _wait_for_table_listing(
    client: Any,
    database: str,
    table: str,
    *,
    want: Literal["present", "absent"],
    timeout: float,
    cluster: str | None,
) -> None:
    fanout = resolve_replica_fanout_or_raise(client, cluster)
    db = database.replace("\\", "\\\\").replace("'", "\\'")
    name = table.replace("\\", "\\\\").replace("'", "\\'")
    if fanout:
        # Distinct hosts, so a replica that does not answer cannot count as one that lists it.
        quoted_cluster = fanout.cluster.replace("\\", "\\\\").replace("'", "\\'")
        sql = (
            f"SELECT {fanout.replicas} AS replicas, count(DISTINCT hostName()) AS listed "
            f"FROM clusterAllReplicas('{quoted_cluster}', system.tables) "
            f"WHERE database = '{db}' AND name = '{name}'"
        )
    else:
        sql = (
            "SELECT 1 AS replicas, count() AS listed FROM system.tables "
            f"WHERE database = '{db}' AND name = '{name}'"
        )

    def done(value: Any) -> bool:
        listed = int(value["listed"])
        return listed >= int(value["replicas"]) if want == "present" else listed == 0

    row = poll_until(lambda: client.query(sql).rows[0], done, timeout=timeout)
    if not done(row):
        msg = (
            f"{database}.{table} is listed on {row['listed']} of "
            f"{row['replicas']} replicas after {timeout}s"
        )
        raise AssertionError(msg)


def run_on_every_replica(
    client: Any,
    env: LiveEnv,
    statement: str,
    *,
    timeout: float = 60.0,
    interval: float = 0.5,
) -> None:
    # SYSTEM statements act only on the replica that serves them, and ObsessionDB refuses
    # ON CLUSTER. The statement must be safe to repeat, and its table must be on every replica:
    # SYSTEM STOP MERGES on a missing table succeeds and does nothing. Rounds are a random time
    # apart, or concurrent callers could keep a round-robin balancer on the same replica.
    fanout = resolve_replica_fanout_or_raise(client)
    if fanout is None:
        client.execute(statement)
        return
    tag = f"chkit_e2e_every_replica_{create_run_tag()}"
    coverage = (
        f"SELECT (SELECT count(DISTINCT hostName()) FROM {all_replicas(fanout, 'system.one')})"
        f" AS replicas, (SELECT count(DISTINCT hostName()) FROM "
        f"{all_replicas(fanout, 'system.query_log')} WHERE event_date >= yesterday() AND "
        f"type = 'QueryFinish' AND log_comment = {string_literal(tag)}) AS ran "
        "SETTINGS skip_unavailable_shards = 0"
    )
    deadline = time.monotonic() + timeout
    while True:
        for _ in range(fanout.replicas):
            _send_on_new_connection(env, statement, {"log_comment": tag})
        for _ in range(fanout.replicas):
            _send_on_new_connection(env, "SYSTEM FLUSH LOGS")
        row = client.query(coverage).rows[0]
        replicas = int(row["replicas"])
        ran = int(row["ran"])
        if replicas > 0 and ran >= replicas:
            return
        if time.monotonic() >= deadline:
            msg = (
                f"run_on_every_replica: {statement} ran on {ran} of {replicas} "
                f"replicas after {timeout}s"
            )
            raise AssertionError(msg)
        time.sleep(interval * (0.5 + random.random()))


def _send_on_new_connection(env: LiveEnv, sql: str, settings: dict[str, str] | None = None) -> None:
    # A connection of its own, so no affinity keeps it on the previous replica.
    credentials = base64.b64encode(
        f"{env.clickhouse_user}:{env.clickhouse_password}".encode()
    ).decode()
    request = urllib.request.Request(
        f"{env.clickhouse_url.rstrip('/')}/?{urlencode(settings or {})}",
        data=sql.encode(),
        headers={"Authorization": f"Basic {credentials}", "Connection": "close"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            response.read()
    except urllib.error.HTTPError as error:
        msg = f"{sql}: HTTP {error.code}: {error.read().decode(errors='replace')}"
        raise RuntimeError(msg) from error


class _CliResultLike(Protocol):
    @property
    def exit_code(self) -> int: ...

    @property
    def output(self) -> str: ...


def format_test_diagnostic(
    label: str,
    result: _CliResultLike,
    extra: dict[str, Any] | None = None,
) -> str:
    parts = [
        f"--- {label} ---",
        f"exitCode: {result.exit_code}",
        f"output:\n{result.output}",
    ]
    if extra:
        parts.append(f"extra: {json.dumps(extra, indent=2, default=repr)}")
    return "\n".join(parts)


__all__ = [
    "LOCAL_STACK_ENV",
    "LiveEnv",
    "create_database",
    "create_journal_table_name",
    "create_prefix",
    "create_run_tag",
    "format_test_diagnostic",
    "get_required_env",
    "live_env_to_client_kwargs",
    "poll_until",
    "quote_ident",
    "resolve_live_env",
    "run_on_every_replica",
    "run_once_visible",
    "wait_for_table_absent_on_every_replica",
    "wait_for_table_on_every_replica",
]



def held_lock_claim(client: Any, database: str, journal_table: str) -> str:
    prefix = "__chkit_migrate_lock__/"
    rows = client.query(
        f"SELECT substring(name, {len(prefix) + 1}) AS claim "
        f"FROM {quote_ident(database)}.{quote_ident(journal_table)} "
        f"WHERE startsWith(name, '{prefix}') GROUP BY name "
        "HAVING max(applied_at) < toDateTime64('2299-01-01 00:00:00', 3, 'UTC') "
        "SETTINGS select_sequential_consistency = 1"
    ).rows
    assert len(rows) == 1, f"expected one held migrate lock claim, found {rows}"
    return str(rows[0]["claim"])
