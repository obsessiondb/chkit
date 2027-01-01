from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path

from chkit.cli.commands.migrate_apply import non_select_barriers
from chkit.cli.commands.migrate_errors import PendingNonSelectBarrier
from chkit.cli.safety_markers import extract_statement_operations
from chkit.core.sql_splitter import extract_executable_statements


def find_pending_non_select_barriers(
    migrations_dir: Path, pending: Sequence[str]
) -> list[PendingNonSelectBarrier]:
    found: list[PendingNonSelectBarrier] = []
    for migration in pending:
        sql = (migrations_dir / migration).read_text(encoding="utf-8")
        found.extend(
            non_select_barriers(
                migration,
                extract_executable_statements(sql),
                extract_statement_operations(sql),
            )
        )
    return found
