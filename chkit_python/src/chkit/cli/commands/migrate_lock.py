"""The TS CLI reads and writes the same claim rows, so both must keep this protocol."""

from __future__ import annotations

import json
import os
import random
import socket
import threading
import time
import uuid
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from chkit import __version__
from chkit.cli.commands.migrate_errors import MigrateError
from chkit.clickhouse.client import clickhouse_error_message
from chkit.clickhouse.replicas import ReplicaFanout

if TYPE_CHECKING:
    from chkit.cli.commands.migrate_query_intents import QueryIdentity

LOCK_ROW_PREFIX = "__chkit_migrate_lock__/"
_READ_ATTEMPTS = 3
_READ_RETRY_MS = 1_000
# Newer than any heartbeat, so a release wins in ReplacingMergeTree(applied_at).
RELEASED_AT = "2299-12-31 23:59:59.000"
_RELEASED_FROM = "toDateTime64('2299-01-01 00:00:00', 3, 'UTC')"


@dataclass(frozen=True, slots=True)
class LockTimings:
    lease_ms: float = 120_000
    valid_ms: float = 60_000
    heartbeat_ms: float = 10_000
    # Server clocks of different replicas can disagree.
    observe_margin_ms: float = 5_000
    attempts: int = 5
    backoff_min_ms: float = 500
    backoff_max_ms: float = 2_000


LOCK_TIMINGS = LockTimings()


@dataclass(frozen=True, slots=True)
class LockTarget:
    database: str
    journal_table: str
    fanout: ReplicaFanout | None


@dataclass(frozen=True, slots=True)
class TakeoverReservation:
    claim: str
    holder: str
    before_release: Callable[[], None] | None = None
    resume_pending: Callable[[list[dict[str, str]]], None] | None = None


@dataclass(frozen=True, slots=True)
class LockHolder:
    host: str
    pid: int
    chkit_version: str
    started_at: str
    # 0 for the claim, then one per heartbeat.
    beat: int


@dataclass(frozen=True, slots=True)
class LockClaim:
    name: str
    holder: LockHolder | None
    raw_holder: str
    released: bool
    version: str
    # By the server's clocks.
    age_ms: float


@dataclass(slots=True)
class LockDeps:
    now: Callable[[], float] = field(default=lambda: time.monotonic() * 1000)
    sleep: Callable[[float], None] = field(default=lambda ms: time.sleep(ms / 1000))
    random: Callable[[], float] = field(default=random.random)
    new_id: Callable[[], str] = field(default=lambda: str(uuid.uuid4()))
    timings: LockTimings = LOCK_TIMINGS


def migrate_lock_disabled() -> bool:
    value = (os.environ.get("CHKIT_MIGRATE_LOCK") or "").strip().lower()
    return value in ("off", "0", "false")


def async_without_lock_accepted() -> bool:
    value = (os.environ.get("CHKIT_MIGRATE_ASYNC_WITHOUT_LOCK") or "").strip().lower()
    return value in ("1", "true", "on")


def _escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace("'", "\\'")


def _quote_name(value: str) -> str:
    return "`" + value.replace("\\", "\\\\").replace("`", "\\`") + "`"


def claim_insert_sql(
    target: LockTarget,
    name: str,
    holder_json: str,
    *,
    released: bool,
    after: str | None = None,
) -> str:
    # Above the last version read back, or ReplacingMergeTree could keep the older row.
    if released:
        version = f"toDateTime64('{RELEASED_AT}', 3, 'UTC')"
    elif after is None:
        version = "now64(3)"
    else:
        version = (
            f"greatest(now64(3), toDateTime64('{_escape(after)}', 3, 'UTC') "
            "+ toIntervalMillisecond(1))"
        )
    return (
        f"INSERT INTO {_quote_name(target.database)}.{target.journal_table} "
        "(name, applied_at, checksum, chkit_version, migration_completed, operations) "
        f"SELECT '{_escape(name)}', {version}, '{_escape(holder_json)}', "
        f"'{_escape(__version__)}', false, []"
    )


def claims_select_sql(target: LockTarget, own: str) -> str:
    # A read that misses a replica could miss the claim on it, so it must fail instead.
    settings = " SETTINGS skip_unavailable_shards = 0" if target.fanout is not None else ""
    if target.fanout is not None:
        source = (
            f"clusterAllReplicas('{_escape(target.fanout.cluster)}', "
            f"'{_escape(target.database)}', '{target.journal_table}')"
        )
    else:
        source = f"{_quote_name(target.database)}.{target.journal_table}"
    return (
        f"SELECT name, latest.2 AS holder, latest.1 >= {_RELEASED_FROM} AS released, "
        "toString(latest.1) AS version, "
        "toString(toUnixTimestamp64Milli(now64(3)) - toUnixTimestamp64Milli(latest.1)) AS age_ms "
        "FROM (SELECT name, argMax(tuple(applied_at, checksum), "
        "tuple(applied_at, JSONExtractInt(checksum, 'beat'))) AS latest "
        f"FROM {source} WHERE startsWith(name, '{LOCK_ROW_PREFIX}') GROUP BY name) "
        f"WHERE NOT released OR name = '{_escape(own)}' ORDER BY name{settings}"
    )


def _write_settings(target: LockTarget) -> dict[str, Any] | None:
    # select_sequential_consistency sees an INSERT only once a quorum has it.
    if target.fanout is not None:
        return None
    return {"insert_quorum": "auto", "insert_quorum_parallel": 0}


def _read_settings(target: LockTarget) -> dict[str, Any] | None:
    return None if target.fanout is not None else {"select_sequential_consistency": "1"}


def _parse_bool(value: Any) -> bool:
    return value is True or value in {1, "1", "true"}


def _parse_holder(raw: str) -> LockHolder | None:
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(value, dict):
        return None
    host, pid = value.get("host"), value.get("pid")
    if not isinstance(host, str) or not isinstance(pid, int) or isinstance(pid, bool):
        return None
    return LockHolder(
        host=host,
        pid=pid,
        chkit_version=str(value.get("chkitVersion", "")),
        started_at=str(value.get("startedAt", "")),
        beat=_beat(value.get("beat")),
    )


def _beat(value: Any) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) else -1


def _read_claims(client: Any, target: LockTarget, own: str) -> list[LockClaim]:
    rows = client.query(claims_select_sql(target, own), _read_settings(target)).rows
    return [
        LockClaim(
            name=str(row["name"]),
            holder=_parse_holder(str(row["holder"])),
            raw_holder=str(row["holder"]),
            released=_parse_bool(row["released"]),
            version=str(row["version"]),
            age_ms=float(row["age_ms"]),
        )
        for row in rows
    ]


def _write_claim(
    client: Any,
    target: LockTarget,
    name: str,
    holder_json: str,
    *,
    released: bool,
    after: str | None = None,
) -> None:
    client.execute(
        claim_insert_sql(target, name, holder_json, released=released, after=after),
        _write_settings(target),
    )


def _claim_id(claim: LockClaim) -> str:
    return claim.name[len(LOCK_ROW_PREFIX) :]


def describe_holder(claim: LockClaim) -> str:
    holder = claim.holder
    if holder is None:
        who = claim.raw_holder or "no holder details"
    else:
        who = (
            f"pid {holder.pid} on host {holder.host} (chkit {holder.chkit_version}), "
            f"started {holder.started_at}"
        )
    return f"claim {_claim_id(claim)}: {who}"


def _js_round(value: float) -> int:
    return int(value + 0.5) if value >= 0 else -int(-value + 0.5)


def _locked_error(
    target: LockTarget, others: list[LockClaim], timings: LockTimings
) -> MigrateError:
    where = f"{target.database}.{target.journal_table}"
    if not others:
        return MigrateError(
            "migrate_locked",
            f"Could not take the migrate lock on {where} in {timings.attempts} attempts: "
            "reading the claim back took too long. Run again.",
        )
    lines = [
        f"  {describe_holder(claim)}; last heartbeat {_s(claim.age_ms)}s ago, "
        f"free in {_s(timings.lease_ms - claim.age_ms)}s unless renewed"
        for claim in others
    ]
    body = "\n".join(lines)
    return MigrateError(
        "migrate_locked",
        f"Another chkit migrate run holds the migrate lock on {where}:\n{body}\n"
        "Wait for it to finish and run again. A run that stopped without releasing the lock "
        f"(killed, crashed) loses it {_seconds(timings.lease_ms)}s after its last heartbeat. "
        "If you are sure that run is no longer running, re-run with "
        f"--break-lock {_claim_id(others[0])}.",
    )


def _s(ms: float) -> int:
    return max(0, _js_round(ms / 1000))


def _seconds(ms: float) -> str:
    value = ms / 1000
    return str(int(value)) if value == int(value) else str(value)


def _unverifiable_error(target: LockTarget) -> MigrateError:
    return MigrateError(
        "migrate_lock_unverifiable",
        f"Cannot take the migrate lock on {target.database}.{target.journal_table}: a read right "
        "after this run wrote its claim did not return it, so this target does not give the "
        "read-after-write consistency the lock relies on. Make sure no other migrate runs, "
        "then set CHKIT_MIGRATE_LOCK=off to migrate without the lock.",
    )


def _break_claim(
    client: Any, target: LockTarget, claim_id: str, log: Callable[[str], None]
) -> None:
    claim = next(
        (
            item
            for item in _read_claims(client, target, "")
            if not item.released and claim_id in (_claim_id(item), item.name)
        ),
        None,
    )
    if claim is None:
        log(
            f"--break-lock: claim {claim_id} does not hold the migrate lock; "
            "taking the lock as usual."
        )
        return
    _write_claim(client, target, claim.name, claim.raw_holder, released=True)
    log(f"Broke the migrate lock of {describe_holder(claim)}.")


def _release_stopped_claims(
    client: Any,
    target: LockTarget,
    stale: list[LockClaim],
    deps: LockDeps,
    log: Callable[[str], None],
) -> list[LockClaim]:
    # A run whose claim kept its version this long makes no request any more.
    timings = deps.timings
    holders = "; ".join(describe_holder(claim) for claim in stale)
    log(
        f"The migrate lock is held by {holders}, with no heartbeat for "
        f"{_s(min(claim.age_ms for claim in stale))}s; checking for "
        f"{_s(timings.valid_ms + timings.observe_margin_ms)}s that it stopped."
    )
    deps.sleep(timings.valid_ms + timings.observe_margin_ms)
    current = {claim.name: claim for claim in _read_claims(client, target, "")}
    alive: list[LockClaim] = []
    for claim in stale:
        now = current.get(claim.name)
        if now is None or now.released:
            continue
        if now.version != claim.version or now.raw_holder != claim.raw_holder:
            alive.append(now)
            continue
        _write_claim(client, target, claim.name, claim.raw_holder, released=True)
        log(
            f"Released the migrate lock of {describe_holder(claim)}, "
            "which stopped without releasing it."
        )
    return alive


class MigrateLock:
    def __init__(
        self,
        client: Any,
        heartbeat_client: Any,
        target: LockTarget,
        *,
        name: str,
        holder: dict[str, Any],
        confirmed_at: float,
        version: str,
        deps: LockDeps,
        log: Callable[[str], None],
    ) -> None:
        self._client = client
        self._heartbeat_client = heartbeat_client
        self._target = target
        self._name = name
        self._holder = holder
        self._confirmed_at = confirmed_at
        self._version = version
        self._beat = 0
        self._deps = deps
        self._log = log
        self.release_failed = False
        self._lost: str | None = None
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="chkit-migrate-lock", daemon=True)
        self._thread.start()

    @property
    def claim_id(self) -> str:
        return self._name.removeprefix(LOCK_ROW_PREFIX)

    def _holder_json(self, beat: int) -> str:
        return json.dumps({**self._holder, "beat": beat}, separators=(",", ":"), ensure_ascii=False)

    def _lapsed(self, at: float) -> bool:
        return at - self._confirmed_at > self._deps.timings.valid_ms

    def _lapsed_reason(self, at: float) -> str:
        return f"no heartbeat was acknowledged for {_s(at - self._confirmed_at)}s"

    def _run(self) -> None:
        while not self._stop.wait(self._deps.timings.heartbeat_ms / 1000):
            if self._lost is not None:
                return
            self._heartbeat()

    def _read_own(self) -> LockClaim | None:
        attempt = 1
        while True:
            try:
                return next(
                    (
                        claim
                        for claim in _read_claims(self._heartbeat_client, self._target, self._name)
                        if claim.name == self._name
                    ),
                    None,
                )
            except Exception:
                if attempt >= _READ_ATTEMPTS:
                    raise
                attempt += 1
                self._deps.sleep(_READ_RETRY_MS)

    def _lose(self, reason: str) -> None:
        if self._lost is None:
            self._lost = reason

    def _heartbeat(self) -> None:
        # Each heartbeat must read back before the next: one that lands later could tie it.
        sent_at = self._deps.now()
        if self._lapsed(sent_at):
            self._lose(self._lapsed_reason(sent_at))
            return
        self._beat += 1
        write_error: Exception | None = None
        try:
            _write_claim(
                self._heartbeat_client,
                self._target,
                self._name,
                self._holder_json(self._beat),
                released=False,
                after=self._version,
            )
        except Exception as error:
            write_error = error
        try:
            own = self._read_own()
        except Exception as error:
            self._lose(f"cannot read its claim back ({clickhouse_error_message(error)})")
            return
        if self._stop.is_set():
            return
        if own is not None and own.released:
            self._lose("another run released it (--break-lock)")
            return
        if own is None or own.holder is None or own.holder.beat != self._beat:
            self._lose(
                "its heartbeat did not read back"
                if write_error is None
                else f"a heartbeat failed ({clickhouse_error_message(write_error)}) "
                "and may still reach the server"
            )
            return
        acked = self._deps.now()
        if self._lapsed(acked):
            self._lose(self._lapsed_reason(acked))
            return
        self._version = own.version
        self._confirmed_at = sent_at

    def assert_held(self) -> None:
        now = self._deps.now()
        if self._lost is None and self._lapsed(now):
            self._lost = self._lapsed_reason(now)
        if self._lost is None:
            return
        raise MigrateError(
            "migrate_lock_lost",
            f"This run lost the migrate lock on {self._target.database}."
            f"{self._target.journal_table} ({self._lost}), so it stopped before its next "
            "request: another run may have taken the lock. Check the journal with chkit "
            "status, then run migrate again.",
        )

    def release(self) -> None:
        self._stop.set()
        # A heartbeat in flight would race the release write; a hung one still loses to it.
        self._thread.join(timeout=5)
        try:
            _write_claim(
                self._client,
                self._target,
                self._name,
                self._holder_json(self._beat),
                released=True,
            )
        except Exception as error:
            self.release_failed = True
            self._log(
                f"⚠ Could not release the migrate lock ({error}); other runs can take it "
                f"{_seconds(self._deps.timings.lease_ms)}s after this run's last heartbeat."
            )


def acquire_migrate_lock(
    client: Any,
    target: LockTarget,
    *,
    break_lock: str | None,
    log: Callable[[str], None],
    heartbeat_client: Any = None,
    deps: LockDeps | None = None,
    query_tracking: QueryIdentity | None = None,
    takeover: TakeoverReservation | None = None,
) -> MigrateLock:
    # A client with an HTTP session cannot renew the claim while its statement runs.
    deps = deps or LockDeps()
    timings = deps.timings
    holder = {
        "host": socket.gethostname(),
        "pid": os.getpid(),
        "chkitVersion": __version__,
        "startedAt": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z",
        "beat": 0,
        **({"queries": query_tracking.to_payload()} if query_tracking is not None else {}),
        **({"recoveryOf": takeover.claim} if takeover is not None else {}),
    }
    holder_json = json.dumps(holder, separators=(",", ":"), ensure_ascii=False)
    if takeover is not None:
        if break_lock != takeover.claim:
            raise MigrateError(
                "invalid_usage", "Cancellation requires the same --break-lock claim.",
            )
        return _takeover_lock(
            client, target, takeover=takeover, holder=holder, holder_json=holder_json,
            heartbeat_client=heartbeat_client, deps=deps, log=log,
        )
    if break_lock is not None:
        _break_claim(client, target, break_lock, log)

    attempt = 1
    while True:
        name = f"{LOCK_ROW_PREFIX}{deps.new_id()}"
        sent_at = deps.now()
        _write_claim(client, target, name, holder_json, released=False)
        claims = _read_claims(client, target, name)
        own = next((claim for claim in claims if claim.name == name), None)
        others = [claim for claim in claims if claim.name != name and not claim.released]
        if (
            own is not None
            and not own.released
            and not others
            and deps.now() - sent_at <= timings.valid_ms
        ):
            return MigrateLock(
                client,
                heartbeat_client if heartbeat_client is not None else client,
                target,
                name=name,
                holder=holder,
                confirmed_at=sent_at,
                version=own.version,
                deps=deps,
                log=log,
            )
        _write_claim(client, target, name, holder_json, released=True)
        if own is None:
            raise _unverifiable_error(target)
        live = [claim for claim in others if claim.age_ms < timings.lease_ms]
        if not live and others:
            alive = _release_stopped_claims(client, target, others, deps, log)
            if alive:
                raise _locked_error(target, alive, timings)
            continue
        if attempt >= timings.attempts:
            raise _locked_error(target, live, timings)
        attempt += 1
        spread = timings.backoff_max_ms - timings.backoff_min_ms
        deps.sleep(timings.backoff_min_ms + deps.random() * spread)


def _takeover_lock(
    client: Any, target: LockTarget, *, takeover: TakeoverReservation, holder: dict[str, Any],
    holder_json: str, heartbeat_client: Any, deps: LockDeps, log: Callable[[str], None],
) -> MigrateLock:
    name = f"{LOCK_ROW_PREFIX}{deps.new_id()}"
    sent_at = deps.now()
    try:
        _write_claim(client, target, name, holder_json, released=False)
        predecessor_name = f"{LOCK_ROW_PREFIX}{takeover.claim}"
        claims = _read_claims(client, target, predecessor_name)
        own = next((claim for claim in claims if claim.name == name), None)
        predecessor = next((claim for claim in claims if claim.name == predecessor_name), None)
        others = [
            claim for claim in claims
            if not claim.released and claim.name not in {name, predecessor_name}
        ]
        if own is None or own.released or deps.now() - sent_at > deps.timings.valid_ms:
            raise _unverifiable_error(target)
        if predecessor is None or predecessor.raw_holder != takeover.holder:
            raise MigrateError(
                "migrate_cancellation_failed",
                "The predecessor claim changed or disappeared before takeover; "
                "no query was canceled.",
            )
        if others:
            if takeover.resume_pending is None:
                raise _locked_error(target, others, deps.timings)
            takeover.resume_pending([
                {"claim": item.name.removeprefix(LOCK_ROW_PREFIX), "holder": item.raw_holder}
                for item in others
            ])
            live = [claim for claim in others if claim.age_ms < deps.timings.lease_ms]
            if live:
                raise _locked_error(target, live, deps.timings)
            alive = _release_stopped_claims(client, target, others, deps, log)
            if alive:
                raise _locked_error(target, alive, deps.timings)
            _write_claim(client, target, name, holder_json, released=True)
            return _takeover_lock(
                client, target, takeover=takeover, holder=holder, holder_json=holder_json,
                heartbeat_client=heartbeat_client, deps=deps, log=log,
            )
        if takeover.before_release is not None:
            takeover.before_release()
        if deps.now() - sent_at > deps.timings.valid_ms:
            raise _unverifiable_error(target)
        if not predecessor.released:
            _write_claim(client, target, predecessor_name, predecessor.raw_holder, released=True)
        current = _read_claims(client, target, name)
        confirmed = next((claim for claim in current if claim.name == name), None)
        remaining = [claim for claim in current if not claim.released and claim.name != name]
        if confirmed is None or confirmed.released or deps.now() - sent_at > deps.timings.valid_ms:
            raise _unverifiable_error(target)
        if remaining:
            raise _locked_error(target, remaining, deps.timings)
        return MigrateLock(
            client, heartbeat_client if heartbeat_client is not None else client, target,
            name=name, holder=holder, confirmed_at=sent_at, version=confirmed.version,
            deps=deps, log=log,
        )
    except BaseException:
        with suppress(Exception):
            _write_claim(client, target, name, holder_json, released=True)
        raise


class GuardedClient:
    __slots__ = ("_check", "_client")

    def __init__(self, client: Any, check: Callable[[], None]) -> None:
        self._client = client
        self._check = check

    def __getattr__(self, name: str) -> Any:
        if name == "execute":
            execute_guarded = getattr(self._client, "execute_guarded", None)
            if execute_guarded is not None:
                def guarded_execute(statement: str, settings: dict[str, Any] | None = None) -> None:
                    execute_guarded(statement, self._check, settings)

                return guarded_execute
        value = getattr(self._client, name)
        if not callable(value) or name == "close":
            return value

        def guarded(*args: Any, **kwargs: Any) -> Any:
            self._check()
            return value(*args, **kwargs)

        return guarded


__all__ = [
    "LOCK_ROW_PREFIX",
    "LOCK_TIMINGS",
    "RELEASED_AT",
    "GuardedClient",
    "LockDeps",
    "LockTarget",
    "LockTimings",
    "MigrateLock",
    "acquire_migrate_lock",
    "async_without_lock_accepted",
    "claim_insert_sql",
    "claims_select_sql",
    "migrate_lock_disabled",
]
