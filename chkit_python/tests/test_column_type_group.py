"""Port of ``packages/core/src/column-type-group.test.ts`` (#927).

The statements are the same as in TS, so the live run of these cases is only in
``packages/cli/src/test/migrate-type-change-defaults.obsessiondb.e2e.test.ts``.
"""

from __future__ import annotations

from typing import Any

import pytest

from chkit import materialized_view
from chkit.core.column_type_group import group_type_changes
from chkit.core.model import MigrationOperation, SchemaDefinition
from chkit.core.planner import plan_diff
from tests.type_change_cases import FIXTURE, cases, definition


@pytest.mark.parametrize("case", cases(), ids=lambda case: case["label"])
def test_merges_a_type_change_with_the_changed_expressions_that_read_it(case: dict[str, Any]) -> None:
    plan = plan_diff([definition(case["before"])], [definition(case["after"])])
    assert [op.sql for op in plan.operations] == [
        f"ALTER TABLE app.t {commands};" for commands in case["plan"]
    ]


@pytest.mark.parametrize("reader", FIXTURE["readers"], ids=lambda reader: reader["label"])
def test_plans_the_same_with_an_expression_outside_the_columns(reader: dict[str, Any]) -> None:
    change = next(case for case in cases() if case["label"] == "columns read by a third expression")
    extra = reader.get("table", {})
    views: list[SchemaDefinition] = []
    if "view" in reader:
        views = [materialized_view(
            database="app", name="v", to={"database": "app", "name": "out"},
            as_=reader["view"].replace("TABLE", "app.t"),
        )]
    plan = plan_diff(
        [definition(change["before"], **extra), *views], [definition(change["after"], **extra), *views]
    )
    assert [op.sql for op in plan.operations] == [
        f"ALTER TABLE app.t {commands};" for commands in change["plan"]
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
