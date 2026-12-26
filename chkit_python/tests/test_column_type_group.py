"""Port of ``packages/core/src/column-type-group.test.ts`` (#927)."""

from __future__ import annotations

from typing import Any

import pytest

from chkit.core.column_type_group import group_type_changes
from chkit.core.model import MigrationOperation, SchemaDefinition
from chkit.core.planner import plan_diff
from tests.type_change_cases import cases, definition


@pytest.mark.parametrize("case", cases(), ids=lambda case: case["label"])
def test_merges_a_type_change_with_the_changed_expressions_that_read_it(case: dict[str, Any]) -> None:
    plan = plan_diff([definition(case["before"])], [definition(case["after"])])
    assert [op.sql for op in plan.operations] == [
        f"ALTER TABLE app.t {commands};" for commands in case["plan"]
    ]


def test_keeps_the_statements_of_a_table_with_a_renamed_column() -> None:
    previous: list[SchemaDefinition] = [definition(["a String", "x UInt64 DEFAULT length(a)"])]
    next_: list[SchemaDefinition] = [definition(["a UInt64", "x UInt64 DEFAULT a + 1"])]
    operations = plan_diff(previous, next_, defer_type_change_groups=True).operations
    rename = MigrationOperation(
        type="alter_table_rename_column",
        key="table:app.t:column_rename:p:q",
        risk="caution",
        sql="ALTER TABLE app.t RENAME COLUMN IF EXISTS `p` TO `q`;",
    )
    grouped = group_type_changes(operations, previous=previous, next_=next_)
    assert grouped == plan_diff(previous, next_).operations
    renamed = [rename, *operations]
    assert group_type_changes(renamed, previous=previous, next_=next_) == renamed
