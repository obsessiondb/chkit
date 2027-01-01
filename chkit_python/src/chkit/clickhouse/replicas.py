"""A load balancer can send each read to a replica that has not applied the latest write yet."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from chkit.core.read_settings import STRICT_READ_SETTINGS as STRICT_READ_SETTINGS  # noqa: PLC0414 -- public re-export

# ObsessionDB services expose their replicas as the cluster named default.
DEFAULT_CLUSTER = "default"


@dataclass(frozen=True)
class ReplicaFanout:
    cluster: str
    replicas: int


# The client is kept in the value so its id() is not reused.
_probes: dict[tuple[int, str], tuple[Any, ReplicaFanout | None]] = {}


def resolve_replica_fanout(client: Any, cluster: str | None = None) -> ReplicaFanout | None:
    try:
        return resolve_replica_fanout_or_raise(client, cluster)
    except Exception:
        return None


def resolve_replica_fanout_or_raise(
    client: Any, cluster: str | None = None
) -> ReplicaFanout | None:
    name = cluster or DEFAULT_CLUSTER
    key = (id(client), name)
    cached = _probes.get(key)
    if cached is not None and cached[0] is client:
        return cached[1]
    fanout = _probe_replicas(client, name)
    _probes[key] = (client, fanout)
    return fanout


def all_replicas(fanout: ReplicaFanout, source: str) -> str:
    return f"clusterAllReplicas({string_literal(fanout.cluster)}, {source})"


def _probe_replicas(client: Any, cluster: str) -> ReplicaFanout | None:
    try:
        rows = client.query(
            "SELECT count(DISTINCT hostName()) AS replicas "
            f"FROM clusterAllReplicas({string_literal(cluster)}, system.one)",
            settings={"default_format": "JSONStrings"},
        ).rows
    except Exception as error:
        if _is_missing_cluster(error) or _is_access_denied(error):
            return None
        raise
    replicas = int(rows[0].get("replicas", 0)) if rows else 0
    return ReplicaFanout(cluster=cluster, replicas=replicas) if replicas > 1 else None


@dataclass(frozen=True)
class ReplicaAccess:
    # partial: a row that a local read does not find may be on another replica.
    kind: str
    fanout: ReplicaFanout | None = None
    reason: str | None = None


def probe_replica_access(client: Any, cluster: str | None = None) -> ReplicaAccess:
    name = cluster or DEFAULT_CLUSTER
    try:
        rows = client.query(
            "SELECT count(DISTINCT hostName()) AS replicas "
            f"FROM clusterAllReplicas({string_literal(name)}, system.one) "
            f"SETTINGS {STRICT_READ_SETTINGS}"
        ).rows
    except Exception as error:
        if _is_missing_cluster(error):
            return ReplicaAccess(
                kind="partial",
                reason=f"the cluster {name} does not exist, so not every replica can be read",
            )
        if _is_access_denied(error):
            return ReplicaAccess(
                kind="partial", reason=f"the user may not read every replica ({error})"
            )
        raise
    replicas = _replica_count(rows)
    if replicas is None:
        return ReplicaAccess(
            kind="partial",
            reason=f"the replica probe of cluster {name} returned no replica count",
        )
    return ReplicaAccess(kind="fanout", fanout=ReplicaFanout(cluster=name, replicas=replicas))


def _replica_count(rows: Any) -> int | None:
    if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], dict):
        return None
    value = rows[0].get("replicas")
    try:
        replicas = int(str(value))
    except ValueError:
        return None
    return replicas if replicas >= 1 else None


_MISSING_CLUSTER_CODES = frozenset({"701", "170"})
_MISSING_CLUSTER_MESSAGE = re.compile(
    r"CLUSTER_DOESNT_EXIST|Requested cluster '.*' not found"
)
_ACCESS_DENIED_MESSAGE = re.compile(r"ACCESS_DENIED|Not enough privileges")
_CODE = re.compile(r"\bcode: (\d+)", re.IGNORECASE)


def _error_code(error: BaseException) -> str | None:
    code = _CODE.search(str(error))
    return code.group(1) if code is not None else None


def _is_missing_cluster(error: BaseException) -> bool:
    # Older servers return BAD_GET instead of CLUSTER_DOESNT_EXIST.
    if _error_code(error) in _MISSING_CLUSTER_CODES:
        return True
    return _MISSING_CLUSTER_MESSAGE.search(str(error)) is not None


def _is_access_denied(error: BaseException) -> bool:
    if _error_code(error) == "497":
        return True
    return _ACCESS_DENIED_MESSAGE.search(str(error)) is not None


def string_literal(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace("'", "\\'")
    return f"'{escaped}'"
