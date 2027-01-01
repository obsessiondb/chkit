from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from chkit.cli.table_scope import (
    database_key_from_operation_key,
    table_key_from_operation_key,
)

_OPERATION_LINE = re.compile(
    r"^--\s*operation:\s*(?P<type>\S+)\s+key=(?P<key>\S+)(?:\s+risk=(?P<risk>\S+))?",
    re.MULTILINE,
)


@dataclass(frozen=True, slots=True)
class ScopeFilterResult:
    in_scope: list[str]

    undetermined: list[str]


def _extract_operation_keys(sql: str) -> list[str]:
    return [match.group("key") for match in _OPERATION_LINE.finditer(sql)]


def filter_pending_by_scope(
    migrations_dir: Path,
    pending: list[str],
    selected_tables: frozenset[str] | set[str],
) -> ScopeFilterResult:
    # Hand-written migrations without markers must be included, not silently skipped.
    selected_databases = {key.split(".", 1)[0] for key in selected_tables}

    in_scope: list[str] = []
    undetermined: list[str] = []

    for file in pending:
        sql = (migrations_dir / file).read_text(encoding="utf-8")
        operation_keys = _extract_operation_keys(sql)

        if not operation_keys:
            in_scope.append(file)
            undetermined.append(file)
            continue

        matches = False
        for op_key in operation_keys:
            target_table = table_key_from_operation_key(op_key)
            if target_table is not None and target_table in selected_tables:
                matches = True
                break
            target_database = database_key_from_operation_key(op_key)
            if target_database is not None and target_database in selected_databases:
                matches = True
                break

        if matches:
            in_scope.append(file)

    return ScopeFilterResult(in_scope=in_scope, undetermined=undetermined)
