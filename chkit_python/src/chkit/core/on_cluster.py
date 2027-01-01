from __future__ import annotations

import re
from typing import Final

from chkit.core.model import MigrationPlan
from chkit.core.sql_lexer import js_regex

_ON_CLUSTER_ANCHORS: Final[tuple[str, ...]] = (
    "CREATE TABLE",
    "CREATE VIEW",
    "CREATE MATERIALIZED VIEW",
    "CREATE DATABASE",
    "CREATE DICTIONARY",
    "CREATE OR REPLACE DICTIONARY",
    "ALTER TABLE",
    "DROP TABLE",
    "DROP VIEW",
    "DROP DICTIONARY",
    "CREATE FUNCTION",
    "DROP DATABASE",
    "ATTACH TABLE",
    "DETACH TABLE",
    "TRUNCATE TABLE",
    "OPTIMIZE TABLE",
)

# These take several object names, so ON CLUSTER goes at the very end.
_ON_CLUSTER_TRAILING_ANCHORS: Final[tuple[str, ...]] = (
    "RENAME TABLE",
    "RENAME DICTIONARY",
    "RENAME DATABASE",
    "EXCHANGE TABLES",
    "EXCHANGE DICTIONARIES",
)


_OBJECT_GUARD: Final[re.Pattern[str]] = re.compile(
    js_regex(r"IF\s+(?:NOT\s+)?EXISTS\s+"), re.IGNORECASE
)

_IDENTIFIER_PART: Final[str] = r"(?:`(?:[^`\\]|\\.|``)*`|[^\s;(.`]+)"

_OBJECT_REF: Final[re.Pattern[str]] = re.compile(
    js_regex(rf"{_IDENTIFIER_PART}(?:\.{_IDENTIFIER_PART})*")
)

# Checked only at the injection point: a COMMENT or a SELECT can contain the words "on cluster".
_ON_CLUSTER_AT_REF: Final[re.Pattern[str]] = re.compile(
    js_regex(r"\s+ON\s+CLUSTER\b"), re.IGNORECASE
)

_ON_CLUSTER_AT_END: Final[re.Pattern[str]] = re.compile(
    js_regex(r"\bON\s+CLUSTER\s+\S+\s*$"), re.IGNORECASE
)


def on_cluster_clause(cluster: str | None) -> str:
    # Quoted so a {cluster} macro works; the config check makes the name safe to interpolate.
    return f" ON CLUSTER '{cluster}'" if cluster else ""


def _inject_on_cluster_clause(sql: str, clause: str) -> str:
    for anchor in _ON_CLUSTER_TRAILING_ANCHORS:
        if not sql.startswith(anchor + " "):
            continue
        body = sql[:-1] if sql.endswith(";") else sql
        if _ON_CLUSTER_AT_END.search(body):
            return sql
        return f"{body}{clause};" if sql.endswith(";") else f"{body}{clause}"
    for anchor in _ON_CLUSTER_ANCHORS:
        if not sql.startswith(anchor + " "):
            continue
        rest = sql[len(anchor) + 1 :]
        guard_match = _OBJECT_GUARD.match(rest)
        guard = guard_match.group(0) if guard_match is not None else ""
        after_guard = rest[len(guard) :]
        ref_match = _OBJECT_REF.match(after_guard)
        if ref_match is None:
            return sql
        ref = ref_match.group(0)
        after_ref = after_guard[len(ref) :]
        if _ON_CLUSTER_AT_REF.match(after_ref):
            return sql
        return f"{anchor} {guard}{ref}{clause}{after_ref}"
    return sql


def apply_on_cluster_to_plan(
    plan: MigrationPlan, cluster: str | None
) -> MigrationPlan:
    if not cluster:
        return plan
    clause = on_cluster_clause(cluster)
    return plan.model_copy(
        update={
            "operations": [
                op.model_copy(
                    update={
                        "sql": _inject_on_cluster_clause(op.sql, clause),
                        "before_retry": _inject_on_cluster_clause(op.before_retry, clause)
                        if op.before_retry is not None
                        else None,
                    }
                )
                for op in plan.operations
            ],
            "rename_suggestions": [
                suggestion.model_copy(
                    update={
                        "confirmation_sql": _inject_on_cluster_clause(
                            suggestion.confirmation_sql, clause
                        )
                    }
                )
                for suggestion in plan.rename_suggestions
            ],
        }
    )
