from __future__ import annotations

import json
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import Any, Literal

from chkit.clickhouse.alter_column_statement import (
    ColumnIntent,
    parse_modify_column_intent,
    parse_rename_column,
)
from chkit.clickhouse.replicas import ReplicaFanout, all_replicas, resolve_replica_fanout

MAX_RETRIES = 20
RETRY_DELAY_SECONDS = 0.5
DEFINITION_WAIT_DEADLINE_SECONDS = 30.0


_KEY_SUFFIXES: dict[str, str] = {
    "alter_materialized_view_modify_refresh": ":refresh",
    "alter_materialized_view_modify_query": ":query",
    "alter_table_add_column": ":column:",
    "alter_table_modify_column": ":column:",
    "alter_table_drop_column": ":column:",
    "alter_table_rename_column": ":column_rename:",
    "alter_table_add_index": ":index:",
    "alter_table_drop_index": ":index:",
    "alter_table_add_projection": ":projection:",
    "alter_table_drop_projection": ":projection:",
    "alter_table_add_constraint": ":constraint:",
    "alter_table_drop_constraint": ":constraint:",
    "alter_table_modify_setting": ":setting:",
    "alter_table_reset_setting": ":setting:",
    "alter_table_modify_ttl": ":ttl",
    "alter_table_modify_comment": ":comment",
    "alter_table_rename_table": ":rename_table",
    "rename_dictionary": ":rename_dictionary",
}
_OBJECT_KEY_PREFIXES = ("table:", "dictionary:", "view:", "materialized_view:")

_COLUMN_FIELDS = ("type", "default_kind", "default_expression", "comment", "compression_codec")


@dataclass(frozen=True)
class _ExpectedColumnValue:
    field: str
    value: str
    prefix: bool = False


def _quote(value: str) -> str:
    return value.replace("\\", "\\\\").replace("'", "\\'")


def _poll(check_fn: Callable[[], bool]) -> None:
    # TypeError and AttributeError are bugs in the check, not lag, so they are not retried.
    deadline = time.monotonic() + DEFINITION_WAIT_DEADLINE_SECONDS
    last_error: BaseException | None = None
    while True:
        try:
            if check_fn():
                return
        except (TypeError, AttributeError):
            raise
        except Exception as error:
            last_error = error
        if time.monotonic() + RETRY_DELAY_SECONDS >= deadline:
            break
        time.sleep(RETRY_DELAY_SECONDS)
    if last_error is not None:
        raise last_error
    msg = "polling exhausted without success or error"
    raise RuntimeError(msg)


# On ObsessionDB, only Memory is proven to stay on the server that created it.
_SERVER_LOCAL_ENGINES = {"Memory", "Log", "TinyLog", "StripeLog", "Set", "Join", "Buffer"}
# A Replicated database copies such a table to every server, so give it time to.
_SERVER_LOCAL_GRACE_SECONDS = 5.0


def _table_fanout(
    reader: Any,
    fanout: ReplicaFanout | None,
    database: str,
    table_name: str,
    *,
    cluster: str | None,
) -> tuple[ReplicaFanout | None, str | None]:
    if fanout is None or cluster:
        return fanout, None
    rows = reader.query(
        "SELECT hostName() AS replica, engine "
        f"FROM {all_replicas(fanout, 'system.tables')} "
        f"WHERE {_table_where(database, table_name)}"
    ).rows
    servers = list(dict.fromkeys(row.get("replica") for row in rows))
    local = all(row.get("engine") in _SERVER_LOCAL_ENGINES for row in rows)
    if not local or not 0 < len(servers) < fanout.replicas:
        return fanout, None
    return replace(fanout, replicas=len(servers)), ", ".join(servers)


def wait_for_table(
    client: Any,
    database: str,
    table_name: str,
    *,
    cluster: str | None = None,
    log: Callable[[str], None] | None = None,
) -> None:
    where = _table_where(database, table_name)
    every_replica = resolve_replica_fanout(client, cluster)
    grace_end = time.monotonic() + _SERVER_LOCAL_GRACE_SECONDS

    def _check() -> bool:
        fanout, only_on = every_replica, None
        if time.monotonic() >= grace_end:
            fanout, only_on = _table_fanout(
                client, every_replica, database, table_name, cluster=cluster
            )
        if not _system_rows_match(client, "system.tables", where, "present", fanout):
            msg = f"waitForTable: {database}.{table_name} not yet visible"
            raise RuntimeError(msg)
        if only_on and log is not None:
            log(
                f"{database}.{table_name} is listed only on server {only_on}: its engine does "
                "not replicate, so queries on other servers do not find it."
            )
        return True

    _poll(_check)

def wait_for_view(
    client: Any, database: str, view_name: str, *, cluster: str | None = None
) -> None:
    _wait_for_system_rows(
        client,
        source="system.tables",
        where=(
            f"database = '{_quote(database)}' AND name = '{_quote(view_name)}' "
            "AND engine LIKE '%View%'"
        ),
        want="present",
        label=f"waitForView: {database}.{view_name} not yet visible",
        cluster=cluster,
    )

def wait_for_dictionary(
    client: Any, database: str, dictionary_name: str, *, cluster: str | None = None
) -> None:
    # Only the uuid shows a replace: system.tables redacts the password and keeps the row.
    where = (
        f"database = '{_quote(database)}' AND name = '{_quote(dictionary_name)}' "
        "AND engine = 'Dictionary'"
    )
    label = f"waitForDictionary: {database}.{dictionary_name} not yet visible"
    fanout = resolve_replica_fanout(client, cluster)

    def _check() -> bool:
        if not _dictionary_catalog_visible(client, where, fanout):
            raise RuntimeError(label)
        return True

    _poll(_check)

def wait_for_column(
    client: Any,
    database: str,
    table_name: str,
    column_name: str,
    *,
    cluster: str | None = None,
) -> None:
    _wait_for_system_rows(
        client,
        source="system.columns",
        where=(
            f"database = '{_quote(database)}' "
            f"AND table = '{_quote(table_name)}' "
            f"AND name = '{_quote(column_name)}'"
        ),
        want="present",
        label=f"waitForColumn: {database}.{table_name}.{column_name} not yet visible",
        cluster=cluster,
    )

def wait_for_table_absent(
    client: Any, database: str, table_name: str, *, cluster: str | None = None
) -> None:
    _wait_for_system_rows(
        client,
        source="system.tables",
        where=f"database = '{_quote(database)}' AND name = '{_quote(table_name)}'",
        want="absent",
        label=f"waitForTableAbsent: {database}.{table_name} still present",
        cluster=cluster,
    )

def wait_for_column_absent(
    client: Any,
    database: str,
    table_name: str,
    column_name: str,
    *,
    cluster: str | None = None,
) -> None:
    _wait_for_system_rows(
        client,
        source="system.columns",
        where=(
            f"database = '{_quote(database)}' "
            f"AND table = '{_quote(table_name)}' "
            f"AND name = '{_quote(column_name)}'"
        ),
        want="absent",
        label=f"waitForColumnAbsent: {database}.{table_name}.{column_name} still present",
        cluster=cluster,
    )

def wait_for_index(
    client: Any,
    database: str,
    table_name: str,
    index_name: str,
    *,
    cluster: str | None = None,
) -> None:
    _wait_for_system_rows(
        client,
        source="system.data_skipping_indices",
        where=(
            f"database = '{_quote(database)}' "
            f"AND table = '{_quote(table_name)}' "
            f"AND name = '{_quote(index_name)}'"
        ),
        want="present",
        label=f"waitForIndex: {database}.{table_name}.{index_name} not yet visible",
        cluster=cluster,
    )

def wait_for_index_absent(
    client: Any,
    database: str,
    table_name: str,
    index_name: str,
    *,
    cluster: str | None = None,
) -> None:
    _wait_for_system_rows(
        client,
        source="system.data_skipping_indices",
        where=(
            f"database = '{_quote(database)}' "
            f"AND table = '{_quote(table_name)}' "
            f"AND name = '{_quote(index_name)}'"
        ),
        want="absent",
        label=f"waitForIndex: {database}.{table_name}.{index_name} still present",
        cluster=cluster,
    )

def wait_for_projection(
    client: Any,
    database: str,
    table_name: str,
    projection_name: str,
    *,
    cluster: str | None = None,
) -> None:
    _wait_for_system_rows(
        client,
        source="system.projections",
        where=(
            f"database = '{_quote(database)}' "
            f"AND table = '{_quote(table_name)}' "
            f"AND name = '{_quote(projection_name)}'"
        ),
        want="present",
        label=f"waitForProjection: {database}.{table_name}.{projection_name} not yet visible",
        cluster=cluster,
    )

def wait_for_projection_absent(
    client: Any,
    database: str,
    table_name: str,
    projection_name: str,
    *,
    cluster: str | None = None,
) -> None:
    _wait_for_system_rows(
        client,
        source="system.projections",
        where=(
            f"database = '{_quote(database)}' "
            f"AND table = '{_quote(table_name)}' "
            f"AND name = '{_quote(projection_name)}'"
        ),
        want="absent",
        label=(
            f"waitForProjectionAbsent: {database}.{table_name}.{projection_name} "
            "still present"
        ),
        cluster=cluster,
    )

def wait_for_constraint(
    client: Any,
    database: str,
    table_name: str,
    constraint_name: str,
    *,
    cluster: str | None = None,
) -> None:
    # On a lagging replica, DROP IF EXISTS or ADD IF NOT EXISTS would silently do nothing.
    _wait_for_system_rows(
        client,
        source="system.tables",
        where=_constraint_where(database, table_name, constraint_name),
        want="present",
        label=f"waitForConstraint: {database}.{table_name}.{constraint_name} not yet visible",
        cluster=cluster,
    )


def wait_for_constraint_absent(
    client: Any,
    database: str,
    table_name: str,
    constraint_name: str,
    *,
    cluster: str | None = None,
) -> None:
    _wait_for_system_rows(
        client,
        source="system.tables",
        where=_constraint_where(database, table_name, constraint_name),
        want="absent",
        label=(
            f"waitForConstraintAbsent: {database}.{table_name}.{constraint_name} "
            "still present"
        ),
        cluster=cluster,
    )


def wait_for_column_definition(
    client: Any,
    database: str,
    table_name: str,
    column_name: str,
    intent: ColumnIntent,
    *,
    cluster: str | None = None,
) -> None:
    # Agreement alone is not enough: ObsessionDB ignores MODIFY COLUMN ... EPHEMERAL <default>.
    fanout = resolve_replica_fanout(client, cluster)
    expected = _expected_column_values(client, intent)
    source = all_replicas(fanout, "system.columns") if fanout else "system.columns"
    sql = (
        f"SELECT hostName() AS replica, {', '.join(_COLUMN_FIELDS)} FROM {source} "
        f"WHERE database = '{_quote(database)}' AND table = '{_quote(table_name)}' "
        f"AND name = '{_quote(column_name)}'"
    )

    def _check(reader: Any) -> str | None:
        target, _ = _table_fanout(reader, fanout, database, table_name, cluster=cluster)
        replicas = target.replicas if target else 1
        return _column_definition_mismatch(reader.query(sql).rows, replicas, expected)

    _wait_until_applied(client, f"{database}.{table_name}.{column_name} definition", _check)


def wait_for_column_rename(
    client: Any,
    database: str,
    table_name: str,
    from_: str,
    to: str,
    *,
    cluster: str | None = None,
) -> None:
    fanout = resolve_replica_fanout(client, cluster)
    source = all_replicas(fanout, "system.columns") if fanout else "system.columns"
    sql = (
        f"SELECT hostName() AS replica, name FROM {source} "
        f"WHERE database = '{_quote(database)}' AND table = '{_quote(table_name)}' "
        f"AND name IN ('{_quote(from_)}', '{_quote(to)}')"
    )

    def _check(reader: Any) -> str | None:
        target, _ = _table_fanout(reader, fanout, database, table_name, cluster=cluster)
        replicas = target.replicas if target else 1
        rows = reader.query(sql).rows
        stale = [str(row.get("replica")) for row in rows if row.get("name") == from_]
        if stale:
            return f"replica {', '.join(stale)} still lists column {from_}"
        renamed = {row.get("replica") for row in rows if row.get("name") == to}
        if len(renamed) < replicas:
            return f"column {to} is listed on {len(renamed)} of {replicas} replicas"
        return None

    _wait_until_applied(client, f"{database}.{table_name} rename of column {from_} to {to}", _check)


def wait_for_view_query(
    client: Any, database: str, view_name: str, *, cluster: str | None = None
) -> None:
    # A replica that still runs the old query refuses to drop a column the query reads.
    fanout = resolve_replica_fanout(client, cluster)
    replicas = fanout.replicas if fanout else 1
    source = all_replicas(fanout, "system.tables") if fanout else "system.tables"
    sql = (
        f"SELECT count(DISTINCT hostName()) AS replicas, uniqExact(as_select) AS queries "
        f"FROM {source} WHERE database = '{_quote(database)}' AND name = '{_quote(view_name)}'"
    )

    def _check(reader: Any) -> str | None:
        row = reader.query(sql).rows[0]
        listed, queries = int(row["replicas"]), int(row["queries"])
        if listed >= replicas and queries == 1:
            return None
        return f"{listed} of {replicas} replicas list the view, with {queries} different queries"

    _wait_until_applied(client, f"{database}.{view_name} query", _check)


def _wait_until_applied(client: Any, subject: str, check: Callable[[Any], str | None]) -> None:
    # Uses its own connection: a check left running would lock the caller's session.
    deadline = time.monotonic() + DEFINITION_WAIT_DEADLINE_SECONDS
    open_concurrent = getattr(client, "open_concurrent", None)
    concurrent = open_concurrent() if callable(open_concurrent) else None
    reader = concurrent or client
    detail = ""
    checks = 0
    try:
        while True:
            checks += 1
            timed_out, mismatch = _check_before(lambda: check(reader), deadline)
            if timed_out:
                late = f"did not return within the {DEFINITION_WAIT_DEADLINE_SECONDS:g}s deadline"
                detail = f"{detail} (the last check {late})" if detail else f"a check {late}"
                break
            if mismatch is None:
                return
            detail = mismatch
            if time.monotonic() + RETRY_DELAY_SECONDS >= deadline:
                break
            time.sleep(RETRY_DELAY_SECONDS)
    finally:
        if concurrent is not None:
            concurrent.close()
    msg = (
        f"waitForDDLPropagation: {subject} not applied on every replica "
        f"after {checks} checks: {detail}"
    )
    raise RuntimeError(msg)


def _check_before(check: Callable[[], str | None], deadline: float) -> tuple[bool, str | None]:
    outcome: list[str | None] = []

    def _run() -> None:
        try:
            outcome.append(check())
        except Exception as error:
            outcome.append(str(error))

    thread = threading.Thread(target=_run, name="chkit-ddl-propagation-check", daemon=True)
    thread.start()
    thread.join(max(deadline - time.monotonic(), 0))
    if not outcome:
        return True, None
    return False, outcome[0]


def wait_for_exchange(client: Any, statement: str, *, cluster: str | None = None) -> None:
    # On a replica that has not swapped yet, a following DROP would drop the new table.
    if cluster:
        return
    tables = parse_exchange_tables(statement)
    if tables is None:
        return
    fanout = resolve_replica_fanout(client)
    if fanout is None:
        return
    (db1, t1), (db2, t2) = tables
    where = (
        f"(database = '{_quote(db1)}' AND name = '{_quote(t1)}') OR "
        f"(database = '{_quote(db2)}' AND name = '{_quote(t2)}')"
    )
    sql = (
        "SELECT database, name, count(DISTINCT hostName()) AS replicas, "
        "uniqExact(uuid) AS uuids, any(toString(uuid)) AS sample_uuid "
        f"FROM {all_replicas(fanout, 'system.tables')} WHERE {where} GROUP BY database, name"
    )

    def _check(reader: Any) -> str | None:
        rows = reader.query(sql).rows
        if len(rows) < 2:  # noqa: PLR2004 - the two exchanged tables
            return f"only {len(rows)} of the 2 tables are listed"
        for row in rows:
            target, _ = _table_fanout(
                reader, fanout, row["database"], row["name"], cluster=cluster
            )
            replicas = target.replicas if target else 1
            if int(row.get("replicas", 0)) < replicas:
                return (
                    f"{row.get('database')}.{row.get('name')} is listed on "
                    f"{row.get('replicas')} of {replicas} replicas"
                )
            if int(row.get("uuids", 0)) != 1:
                return f"replicas disagree on the uuid of {row.get('database')}.{row.get('name')}"
        if rows[0].get("sample_uuid") == rows[1].get("sample_uuid"):
            return "both names report the same uuid"
        return None

    _wait_until_applied(client, f"EXCHANGE TABLES {db1}.{t1} AND {db2}.{t2}", _check)


_QUOTED_OR_BARE = r"(?:`(?:[^`\\]|\\.)*`|[^\s.`;]+)"
_EXCHANGE_PATTERN = re.compile(
    rf"^\s*EXCHANGE\s+TABLES\s+"
    rf"({_QUOTED_OR_BARE})\.({_QUOTED_OR_BARE})\s+AND\s+"
    rf"({_QUOTED_OR_BARE})\.({_QUOTED_OR_BARE})",
    re.IGNORECASE,
)


def parse_exchange_tables(statement: str) -> tuple[tuple[str, str], tuple[str, str]] | None:
    match = _EXCHANGE_PATTERN.match(statement)
    if match is None:
        return None
    db1, t1, db2, t2 = (_unquote_identifier(part) for part in match.groups())
    return (db1, t1), (db2, t2)


def _unquote_identifier(identifier: str) -> str:
    if not identifier.startswith("`"):
        return identifier
    return re.sub(r"\\(.)", r"\1", identifier[1:-1])


def _expected_column_values(client: Any, intent: ColumnIntent) -> list[_ExpectedColumnValue]:
    expected: list[_ExpectedColumnValue] = []
    if intent.default_kind is not None:
        expected.append(_ExpectedColumnValue("default_kind", intent.default_kind))
    if intent.default_kind == "":
        expected.append(_ExpectedColumnValue("default_expression", ""))
    if intent.type_default:
        expected.append(
            _ExpectedColumnValue("default_expression", "defaultValueOfTypeName(", prefix=True)
        )
    if intent.comment is not None:
        expected.append(_ExpectedColumnValue("comment", intent.comment))
    if intent.codec_removed:
        expected.append(_ExpectedColumnValue("compression_codec", ""))
    if intent.default_expression is not None:
        formatted = _format_expression(client, intent.default_expression)
        if formatted is not None:
            expected.append(_ExpectedColumnValue("default_expression", formatted))
    return expected


def _format_expression(client: Any, expression: str) -> str | None:
    select = "SELECT "
    try:
        rows = client.query(
            f"SELECT formatQuerySingleLine('{_quote(select + expression)}') AS formatted"
        ).rows
    except Exception:
        return None
    formatted = rows[0].get("formatted") if rows else None
    if not isinstance(formatted, str) or not formatted.startswith(select):
        return None
    return formatted[len(select) :]


def _column_definition_mismatch(
    rows: list[dict[str, Any]],
    replicas: int,
    expected: list[_ExpectedColumnValue],
) -> str | None:
    def value(row: dict[str, Any], field: str) -> str:
        return str(row.get(field) or "")

    listed = list(dict.fromkeys(str(row.get("replica")) for row in rows))
    if len(listed) < replicas:
        where = f" ({', '.join(listed)})" if listed else ""
        return f"the column is listed on {len(listed)} of {replicas} replicas{where}"
    for row in rows:
        off = next(
            (
                want
                for want in expected
                if not (
                    value(row, want.field).startswith(want.value)
                    if want.prefix
                    else value(row, want.field) == want.value
                )
            ),
            None,
        )
        if off is None:
            continue
        sets = f"{_json(off.value)}..." if off.prefix else _json(off.value)
        actual = value(row, off.field)
        unanimous = len(rows) > 1 and all(value(other, off.field) == actual for other in rows)
        lag = (
            "; every replica reports the same, so this is not replication lag: "
            "the server accepted the statement without applying it"
            if unanimous
            else ""
        )
        return (
            f"replica {row.get('replica')} reports {off.field} {_json(actual)}, "
            f"the statement sets {sets}{lag}"
        )
    if not rows:
        return None
    first = rows[0]
    for row in rows[1:]:
        field = next((f for f in _COLUMN_FIELDS if value(row, f) != value(first, f)), None)
        if field is not None:
            return (
                f"replica {row.get('replica')} reports {field} {_json(value(row, field))}, "
                f"replica {first.get('replica')} reports {_json(value(first, field))}"
            )
    return None


def _json(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def _renamed_column(member: str, statement: str | None) -> tuple[str, str] | None:
    parsed = parse_rename_column(statement) if statement is not None else None
    if parsed is not None and f"{parsed[0]}:{parsed[1]}" == member:
        return parsed
    parts = member.split(":")
    if len(parts) == 2 and parts[0] and parts[1]:  # noqa: PLR2004
        return parts[0], parts[1]
    return None


def _table_where(database: str, table_name: str) -> str:
    return f"database = '{_quote(database)}' AND name = '{_quote(table_name)}'"


def _constraint_where(database: str, table_name: str, constraint_name: str) -> str:
    # ClickHouse backquotes a constraint name only when it is not a plain identifier.
    escaped = constraint_name.replace("\\", "\\\\").replace("`", "\\`")
    spellings = [f"CONSTRAINT {constraint_name} ", f"CONSTRAINT `{escaped}` "]
    listed = " OR ".join(
        f"position(create_table_query, '{_quote(spelling)}') > 0" for spelling in spellings
    )
    return f"database = '{_quote(database)}' AND name = '{_quote(table_name)}' AND ({listed})"


def _wait_for_system_rows(
    client: Any,
    *,
    source: str,
    where: str,
    want: Literal["present", "absent"],
    label: str,
    cluster: str | None,
) -> None:
    # An ALTER on a replica that lags behind can write back its stale schema.
    fanout = resolve_replica_fanout(client, cluster)

    def _check() -> bool:
        if not _system_rows_match(client, source, where, want, fanout):
            raise RuntimeError(label)
        return True

    _poll(_check)


def _dictionary_catalog_visible(
    client: Any,
    where: str,
    fanout: ReplicaFanout | None,
) -> bool:
    if fanout is None:
        rows = client.query(f"SELECT 1 AS x FROM system.tables WHERE {where}").rows
        return len(rows) > 0
    rows = client.query(
        "SELECT count(DISTINCT hostName()) AS replicas, "
        "(min(uuid) = max(uuid) "
        "AND min(uuid) != toUUID('00000000-0000-0000-0000-000000000000') "
        "AND count(uuid) = count()) AS agreed "
        f"FROM {all_replicas(fanout, 'system.tables')} WHERE {where}"
    ).rows
    if not rows:
        return False
    replicas = int(rows[0]["replicas"])
    return replicas >= fanout.replicas and _is_agreed(rows[0].get("agreed"))


def _is_agreed(value: object) -> bool:
    return value is True or value in {1, "1"}


def _system_rows_match(
    client: Any,
    source: str,
    where: str,
    want: Literal["present", "absent"],
    fanout: ReplicaFanout | None,
) -> bool:
    if fanout is None:
        rows = client.query(f"SELECT 1 AS x FROM {source} WHERE {where}").rows
        return len(rows) > 0 if want == "present" else len(rows) == 0
    rows = client.query(
        "SELECT count(DISTINCT hostName()) AS replicas "
        f"FROM {all_replicas(fanout, source)} WHERE {where}"
    ).rows
    replicas = int(rows[0]["replicas"]) if rows else 0
    return replicas >= fanout.replicas if want == "present" else replicas == 0


def _parse_operation_key(
    operation_type: str, key: str
) -> tuple[str, str, str | None, str | None, str | None] | None:
    # Names may contain ':', so the object's name runs to the last known suffix.
    prefix = next((p for p in _OBJECT_KEY_PREFIXES if key.startswith(p)), None)
    if prefix is None:
        return None
    rest = key[len(prefix) :]
    dot = rest.find(".")
    if dot < 1 or dot == len(rest) - 1:
        return None
    database = rest[:dot]
    name = rest[dot + 1 :]

    suffix = _KEY_SUFFIXES.get(operation_type)
    at = -1 if suffix is None else name.rfind(suffix)
    if suffix is None or at < 1:
        return database, name, None, None, None
    member = name[at + len(suffix) :]
    return (
        database,
        name[:at],
        member if suffix == ":column:" else None,
        member if suffix == ":index:" else None,
        member if suffix == ":projection:" else None,
    )


def wait_for_ddl_propagation(  # noqa: PLR0911, PLR0912
    client: Any,
    operation_type: str,
    operation_key: str,
    *,
    cluster: str | None = None,
    statement: str | None = None,
    log: Callable[[str], None] | None = None,
) -> None:
    if operation_type == "assert_backfill":
        return
    if operation_type.startswith("cutover_"):
        return
    if operation_type == "exchange_tables":
        if statement is not None:
            wait_for_exchange(client, statement, cluster=cluster)
        return
    parsed = _parse_operation_key(operation_type, operation_key)
    if parsed is None:
        return
    database, table, column, index, projection = parsed

    if operation_type in {"create_table", "alter_rename_table"}:
        wait_for_table(client, database, table, cluster=cluster, log=log)
        return
    if operation_type in {"create_view", "create_materialized_view"}:
        wait_for_view(client, database, table, cluster=cluster)
        return
    if operation_type == "create_dictionary":
        wait_for_dictionary(client, database, table, cluster=cluster)
        return
    if operation_type == "alter_materialized_view_modify_query":
        wait_for_view_query(client, database, table, cluster=cluster)
        return
    # ADD COLUMN IF NOT EXISTS keeps an existing column, so its definition may differ.
    if operation_type in {"alter_table_add_column", "alter_table_modify_column"}:
        if column is not None:
            intent = (
                parse_modify_column_intent(statement, column)
                if operation_type == "alter_table_modify_column" and statement is not None
                else ColumnIntent()
            )
            wait_for_column_definition(client, database, table, column, intent, cluster=cluster)
        return
    if operation_type == "alter_table_rename_column":
        suffix = ":column_rename:"
        member = operation_key[operation_key.rfind(suffix) + len(suffix) :]
        rename = _renamed_column(member, statement) if suffix in operation_key else None
        if rename is not None:
            wait_for_column_rename(client, database, table, *rename, cluster=cluster)
        else:
            wait_for_table(client, database, table, cluster=cluster, log=log)
        return
    if operation_type == "alter_table_drop_column":
        if column is not None:
            wait_for_column_absent(client, database, table, column, cluster=cluster)
        return
    if operation_type in {
        "drop_table",
        "drop_view",
        "drop_materialized_view",
        "drop_dictionary",
    }:
        wait_for_table_absent(client, database, table, cluster=cluster)
        return
    if operation_type == "alter_table_add_index" and index is not None:
        wait_for_index(client, database, table, index, cluster=cluster)
        return
    if operation_type == "alter_table_drop_index" and index is not None:
        wait_for_index_absent(client, database, table, index, cluster=cluster)
        return
    if operation_type in {"alter_table_add_constraint", "alter_table_drop_constraint"}:
        constraint = operation_key[operation_key.rfind(":constraint:") + len(":constraint:") :]
        wait = (
            wait_for_constraint
            if operation_type == "alter_table_add_constraint"
            else wait_for_constraint_absent
        )
        wait(client, database, table, constraint, cluster=cluster)
        return
    if operation_type == "alter_table_add_projection" and projection is not None:
        wait_for_projection(client, database, table, projection, cluster=cluster)
        return
    if operation_type == "alter_table_drop_projection" and projection is not None:
        wait_for_projection_absent(client, database, table, projection, cluster=cluster)
        return

    wait_for_table(client, database, table, cluster=cluster, log=log)
