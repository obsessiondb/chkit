"""The migrate lock against a live server, with a short lease (#716).

Port of ``packages/cli/src/test/migrate-lock.e2e.test.ts``. On a
multi-replica target the claims land on whichever replica takes each request,
so these runs check that every acknowledged claim is read back. Runs against
the server in ``CLICKHOUSE_URL`` / ``CLICKHOUSE_HOST``; an unreachable server
fails the test.
"""

from __future__ import annotations

import os
import time
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace

import pytest

from chkit.cli.commands.migrate_errors import MigrateError
from chkit.cli.commands.migrate_lock import (
    LOCK_ROW_PREFIX,
    LOCK_TIMINGS,
    LockClaim,
    LockDeps,
    LockTarget,
    MigrateLock,
    _read_claims,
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

# Two consecutive heartbeat write+read-back cycles plus the interval must fit
# within valid_ms on a remote replicated target. Keep the lease longer so the
# expiry test's crashed run has lapsed by the time its claim expires.
SHORT = replace(
    LOCK_TIMINGS,
    lease_ms=25_000,
    valid_ms=20_000,
    heartbeat_ms=1_000,
    observe_margin_ms=2_000,
    attempts=1,
)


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


@dataclass
class Live:
    db: ClickHouseClient
    # Another run's connection: a client takes one request at a time.
    other: ClickHouseClient
    target: LockTarget


@pytest.fixture
def live() -> Iterator[Live]:
    db = _connect()
    other = _connect()
    database = f"{create_prefix('py_lock')}db"
    table = "_chkit_migrations"
    db.execute(f"CREATE DATABASE {quote_ident(database)}")
    try:
        db.execute(
            f"CREATE TABLE {quote_ident(database)}.{table} (name String, "
            "applied_at DateTime64(3, 'UTC'), checksum String, chkit_version String, "
            "migration_completed Bool DEFAULT true, operations Array(Tuple(operation_index "
            "Int32, operation_key String, operation_type String, query_id String, status "
            "LowCardinality(String), started_at DateTime64(3, 'UTC'), finished_at "
            "Nullable(DateTime64(3, 'UTC')), last_error String)) DEFAULT []) "
            "ENGINE = ReplacingMergeTree(applied_at) ORDER BY (name) "
            "SETTINGS index_granularity = 1"
        )
        wait_for_table_on_every_replica(db, database, table)
        yield Live(
            db=db,
            other=other,
            target=LockTarget(
                database=database, journal_table=table, fanout=resolve_replica_fanout(db)
            ),
        )
    finally:
        db.execute(f"DROP DATABASE IF EXISTS {quote_ident(database)} SYNC")
        db.close()
        other.close()


def _acquire(
    client: ClickHouseClient, target: LockTarget, deps: LockDeps | None = None
) -> MigrateLock:
    return acquire_migrate_lock(
        client,
        target,
        break_lock=None,
        log=lambda _line: None,
        deps=deps if deps is not None else LockDeps(timings=SHORT),
    )


def _try_acquire(
    client: ClickHouseClient, target: LockTarget, deps: LockDeps | None = None
) -> MigrateLock | MigrateError:
    try:
        return _acquire(client, target, deps)
    except MigrateError as error:
        return error


def _refused(client: ClickHouseClient, target: LockTarget) -> MigrateError:
    result = _try_acquire(client, target)
    assert isinstance(result, MigrateError), "the lock was taken twice"
    return result


def test_a_held_lock_stops_another_run_until_it_is_released(live: Live) -> None:
    held = _acquire(live.db, live.target)
    refused = _refused(live.other, live.target)
    assert refused.code == "migrate_locked"
    assert f"pid {os.getpid()}" in refused.message
    # Heartbeats keep it held past the lease. The first renewal is sent
    # within valid_ms of the claim and holds for valid_ms from its send, so
    # a run still holding after 2 * valid_ms renewed at least twice.
    time.sleep((2 * SHORT.valid_ms + 1_000) / 1000)
    held.assert_held()
    assert _refused(live.other, live.target).code == "migrate_locked"
    held.release()
    _acquire(live.db, live.target).release()


def test_the_claim_of_a_stopped_run_expires_after_the_lease(live: Live) -> None:
    # No heartbeat within the test: the run stopped.
    crashed = _acquire(live.db, live.target, LockDeps(timings=replace(SHORT, heartbeat_ms=600_000)))
    assert _refused(live.other, live.target).code == "migrate_locked"
    time.sleep((SHORT.lease_ms + 500) / 1000)
    with pytest.raises(MigrateError, match="lost the migrate lock"):
        crashed.assert_held()
    name = LOCK_ROW_PREFIX + crashed.claim_id
    before = next((row for row in _read_claims(live.other, live.target, name) if row.name == name), None)
    assert before is not None
    assert not before.released

    # The takeover first watches the stale claim for valid_ms + observe_margin_ms,
    # then releases it: record the waits and log lines in their order.
    events: list[str] = []

    def read_crashed() -> LockClaim | None:
        # Read on the idle connection: the next holder heartbeats on db.
        return next((row for row in _read_claims(live.other, live.target, name) if row.name == name), None)

    def sleep(ms: float) -> None:
        events.append(f"sleep {ms:g}")
        time.sleep(ms / 1000)
        # Still not released when the wait ends.
        crashed_now = read_crashed()
        released = None if crashed_now is None else crashed_now.released
        events.append(f"released after sleep: {released}")

    started = time.monotonic()
    held = acquire_migrate_lock(
        live.db,
        live.target,
        break_lock=None,
        log=events.append,
        deps=LockDeps(timings=SHORT, sleep=sleep),
    )
    try:
        assert (time.monotonic() - started) * 1000 >= SHORT.valid_ms + SHORT.observe_margin_ms
        waited = events.index(f"sleep {SHORT.valid_ms + SHORT.observe_margin_ms:g}")
        released = next(
            index
            for index, line in enumerate(events)
            if line.startswith(f"Released the migrate lock of claim {crashed.claim_id}: ")
            and line.endswith("which stopped without releasing it.")
        )
        assert events[waited + 1] == "released after sleep: False", events
        assert released > waited + 1, events
        after = read_crashed()
        assert after is not None
        assert after.released
    finally:
        held.release()


def test_of_runs_that_claim_at_once_at_most_one_takes_the_lock(live: Live) -> None:
    def run(client: ClickHouseClient, minted: list[str]) -> MigrateLock | MigrateError:
        def new_id() -> str:
            claim_id = str(uuid.uuid4())
            minted.append(claim_id)
            return claim_id

        return _try_acquire(client, live.target, LockDeps(timings=SHORT, new_id=new_id))

    clients = [_connect() for _ in range(4)]
    try:
        with ThreadPoolExecutor(max_workers=len(clients)) as pool:
            for _ in range(10):
                minted: list[list[str]] = [[] for _ in clients]
                results = list(pool.map(run, clients, minted))
                holders = [r for r in results if isinstance(r, MigrateLock)]
                assert len(holders) <= 1
                for holder in holders:
                    holder.release()
                for index, result in enumerate(results):
                    if isinstance(result, MigrateError):
                        assert result.code == "migrate_locked"
                        competing_ids = [
                            claim_id
                            for owner, ids in enumerate(minted)
                            if owner != index
                            for claim_id in ids
                        ]
                        assert any(f"claim {claim_id}:" in result.message for claim_id in competing_ids), result.message
    finally:
        for client in clients:
            client.close()
