"""A swap drops async inserts still in the buffer, which ClickHouse binds to the table's uuid."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from chkit.clickhouse.replicas import all_replicas, resolve_replica_fanout, string_literal

ASYNC_INSERT_WINDOW_MINUTES = 10


def assert_no_fire_and_forget_async_inserts(
    client: Any,
    tables: list[tuple[str, str]],
    *,
    cluster: str | None = None,
    log: Callable[[str], None] | None = None,
) -> None:
    names = [f"{database}.{name}" for database, name in tables]
    fanout = resolve_replica_fanout(client, cluster)
    source = all_replicas(fanout, "system.query_log") if fanout else "system.query_log"
    try:
        rows = client.query(fire_and_forget_inserts_sql(source, names)).rows
    except Exception as error:
        if log is not None:
            first_line = str(error).split("\n")[0]
            log(
                "  warning: could not read system.query_log to check for fire-and-forget "
                f"async inserts into {', '.join(names)} ({first_line}). "
                "Make sure no writer uses async_insert = 1 with wait_for_async_insert = 0 "
                "on these tables."
            )
        return
    found = [row for row in rows if float(row.get("inserts") or 0) > 0]
    if not found:
        return
    counts = ", ".join(f"{row.get('inserts')} into {row.get('table')}" for row in found)
    msg = (
        "Fire-and-forget async inserts (async_insert = 1, wait_for_async_insert = 0) ran in "
        f"the last {ASYNC_INSERT_WINDOW_MINUTES} minutes: {counts}. "
        "ClickHouse drops the buffered rows of such an insert when its table is exchanged or "
        "renamed (TABLE_UUID_MISMATCH at flush), and the writer is never told. "
        "Switch these writers to wait_for_async_insert = 1 (an insert in flight at the swap "
        "then fails with a retryable error) or pause them, "
        f"wait {ASYNC_INSERT_WINDOW_MINUTES} minutes, and run chkit migrate --apply again."
    )
    raise RuntimeError(msg)


def fire_and_forget_inserts_sql(source: str, names: list[str]) -> str:
    def effective(setting: str) -> str:
        literal = string_literal(setting)
        return (
            f"if(mapContains(Settings, {literal}), Settings[{literal}], "
            f"(SELECT default FROM system.settings WHERE name = {literal}))"
        )

    listed = f"[{', '.join(string_literal(name) for name in names)}]"
    return " ".join(
        [
            f"SELECT arrayJoin(arrayIntersect(tables, {listed})) AS table, count() AS inserts "
            f"FROM {source}",
            "WHERE event_date >= yesterday() AND event_time >= now() - INTERVAL "
            f"{ASYNC_INSERT_WINDOW_MINUTES} MINUTE",
            "AND type = 'QueryFinish' AND query_kind = 'Insert' "
            "AND ProfileEvents['AsyncInsertQuery'] > 0",
            f"AND hasAny(tables, {listed})",
            f"AND {effective('wait_for_async_insert')} IN ('0', 'false')",
            "GROUP BY table ORDER BY table",
        ]
    )
