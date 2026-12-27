"""The migrate lock through a long statement on the main client (#874).

Port of ``packages/cli/src/test/migrate-lock-long-statement.e2e.test.ts``. The
run's statements go through a session client, which takes one query at a time,
while its heartbeats renew the claim on a session-less client of their own
(``open_concurrent``, as migrate does). Heartbeats on the main client would wait
for the statement or be refused, and the lock would lapse during it.
"""

from __future__ import annotations

import os
import time
from dataclasses import replace

import pytest

from chkit.cli.commands.migrate_errors import MigrateError
from chkit.cli.commands.migrate_lock import (
    LOCK_TIMINGS,
    LockDeps,
    LockTarget,
    acquire_migrate_lock,
)
from chkit.clickhouse.client import ClickHouseClient
from chkit.clickhouse.replicas import resolve_replica_fanout
from chkit.core.model import ChxResolvedClickHouseConfig
from tests.e2e_testkit import (
    create_prefix,
    quote_ident,
    resolve_live_env,
    wait_for_table_on_every_replica,
)

SHORT = replace(
    LOCK_TIMINGS,
    lease_ms=5_000,
    valid_ms=4_000,
    heartbeat_ms=250,
    observe_margin_ms=500,
    attempts=1,
)
# About 9 s at 0.25 s per row. The first renewal is sent within valid_ms of the
# claim and holds for valid_ms from its send, so a run still holding after
# 2 * valid_ms renewed at least twice.
ROWS = 36


def _connect() -> ClickHouseClient:
    env = resolve_live_env()
    return ClickHouseClient.connect(
        ChxResolvedClickHouseConfig(
            url=env.clickhouse_url,
            username=env.clickhouse_user,
            password=env.clickhouse_password,
            database=env.clickhouse_database,
            secure=env.clickhouse_url.startswith("https:"),
        )
    )


def test_heartbeats_keep_the_migrate_lock_held_through_a_long_statement_on_the_main_client() -> None:
    db = _connect()
    other = _connect()
    database = f"{create_prefix('py_lock_long_statement')}db"
    journal_table = "_chkit_migrations"
    events = f"{quote_ident(database)}.events"
    db.execute(f"CREATE DATABASE {quote_ident(database)}")
    try:
        db.execute(
            f"CREATE TABLE {quote_ident(database)}.{journal_table} (name String, "
            "applied_at DateTime64(3, 'UTC'), checksum String, chkit_version String, "
            "migration_completed Bool DEFAULT true, operations Array(Tuple(operation_index "
            "Int32, operation_key String, operation_type String, query_id String, status "
            "LowCardinality(String), started_at DateTime64(3, 'UTC'), finished_at "
            "Nullable(DateTime64(3, 'UTC')), last_error String)) DEFAULT []) "
            "ENGINE = ReplacingMergeTree(applied_at) ORDER BY (name) "
            "SETTINGS index_granularity = 1"
        )
        db.execute(f"CREATE TABLE {events} (id UInt64) ENGINE = MergeTree ORDER BY id")
        wait_for_table_on_every_replica(db, database, journal_table)
        wait_for_table_on_every_replica(db, database, "events")
        target = LockTarget(
            database=database, journal_table=journal_table, fanout=resolve_replica_fanout(db)
        )
        deps = LockDeps(timings=SHORT)
        heartbeat_client = db.open_concurrent()
        try:
            held = acquire_migrate_lock(
                db,
                target,
                break_lock=None,
                log=lambda _line: None,
                heartbeat_client=heartbeat_client,
                deps=deps,
            )
            try:
                started = time.monotonic()
                db.execute(
                    f"INSERT INTO {events} SELECT number FROM numbers({ROWS}) "
                    "WHERE sleepEachRow(0.25) = 0 SETTINGS max_block_size = 1"
                )
                assert (time.monotonic() - started) * 1000 > 2 * SHORT.valid_ms
                held.assert_held()
                with pytest.raises(MigrateError) as refused:
                    acquire_migrate_lock(
                        other, target, break_lock=None, log=lambda _line: None, deps=deps
                    )
                assert refused.value.code == "migrate_locked"
                assert f"claim {held.claim_id}:" in refused.value.message
                assert f"pid {os.getpid()}" in refused.value.message
            finally:
                held.release()
            acquire_migrate_lock(
                other, target, break_lock=None, log=lambda _line: None, deps=deps
            ).release()
        finally:
            heartbeat_client.close()
    finally:
        db.execute(f"DROP DATABASE IF EXISTS {quote_ident(database)} SYNC")
        db.close()
        other.close()
