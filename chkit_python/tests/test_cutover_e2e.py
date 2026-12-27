"""Zero-downtime cutover of a sort-key change (#202) under concurrent writers.

Port of the ``packages/cli/src/test/cutover*.e2e.test.ts`` files: against the local stack,
and the nested keep scenario on ObsessionDB too. The 2-shard cluster runs the same scenarios in
``tests_cluster/test_cutover_cluster_e2e.py``. An unreachable server fails the
test.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from clickhouse_connect.driver.exceptions import DatabaseError  # type: ignore[import-untyped]

from chkit.clickhouse.client import ClickHouseClient
from chkit.clickhouse.ddl_propagation import wait_for_column, wait_for_table
from chkit.core.cutover import CutoverOptions, CutoverRequest, plan_cutover
from chkit.core.model import ChxResolvedClickHouseConfig, table
from chkit.core.sql import to_create_sql
from tests.cutover_scenario import (
    GRANULARITY_CHANGE,
    CutoverTarget,
    run_backfill_scenario,
    run_keep_scenario,
    run_refused_at_start_scenario,
    run_retry_scenario,
    run_stored_spelling_scenario,
    run_undeclared_primary_key_scenario,
)
from tests.e2e_testkit import create_prefix, quote_ident, resolve_live_env


@pytest.fixture
def target(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[CutoverTarget]:
    env = resolve_live_env()
    remote = env.clickhouse_url.startswith("https")
    config = ChxResolvedClickHouseConfig(
        url=env.clickhouse_url,
        username=env.clickhouse_user,
        password=env.clickhouse_password,
        database=env.clickhouse_database,
        secure=remote,
    )
    admin = ClickHouseClient.connect(config)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("CI", "1")
    # create_cutover_project sets it; monkeypatch restores it afterwards.
    monkeypatch.setenv("CHKIT_JOURNAL_TABLE", "")
    database = env.clickhouse_database
    yield CutoverTarget(
        database=database,
        connection={
            "url": env.clickhouse_url,
            "username": env.clickhouse_user,
            "password": env.clickhouse_password,
            "database": database,
        },
        admin=admin,
        writer_configs=[config, config],
        engine="MergeTree",
        rows_of=lambda table: f"{database}.{table}",
        # A SharedMergeTree replica reads the parts every replica committed.
        read_settings=" SETTINGS select_sequential_consistency = 1" if remote else "",
    )
    admin.close()


def test_statement_1_detects_a_new_undeclared_column_with_the_query_cache_enabled(
    target: CutoverTarget,
) -> None:
    database = target.database
    name = create_prefix("py_cutover_cache")
    qualified = f"{quote_ident(database)}.{quote_ident(name)}"
    old = table(
        database=database, name=name, engine="MergeTree",
        columns=[{"name": "id", "type": "UInt64"}], order_by=["id"],
    )
    new = old.model_copy(update={"settings": {"index_granularity": 4096}})
    cutover = plan_cutover(
        old_def=old, new_def=new, definitions=[new],
        request=CutoverRequest(database=database, table=name, key=["id"]),
        options=CutoverOptions(copy="migration", old_table="keep", stamp="20261024120000"),
    )
    start = cutover.operations[0].sql.rstrip(";")
    settings = {
        "use_query_cache": 1,
        "query_cache_system_table_handling": "save",
        "query_cache_nondeterministic_function_handling": "save",
    }
    db = target.admin
    try:
        db.execute(to_create_sql(old))
        wait_for_table(db, database, name)
        assert len(db.query(start, settings=settings).rows) == 1
        db.execute(f"ALTER TABLE {qualified} ADD COLUMN extra UInt8")
        wait_for_column(db, database, name, "extra")
        with pytest.raises(DatabaseError, match="stores a column that the schema does not declare"):
            db.query(start, settings=settings)
    finally:
        db.execute(f"DROP TABLE IF EXISTS {qualified} SYNC")


@pytest.mark.obsessiondb
def test_keeps_flattened_nested_rows_while_writers_insert(
    target: CutoverTarget, tmp_path: Path
) -> None:
    run_keep_scenario(target, "cutover_keep_nested", tmp_path, nested=True)


def test_copies_flattened_nested_rows_through_backfill_while_the_mirror_is_live(
    target: CutoverTarget, tmp_path: Path
) -> None:
    run_backfill_scenario(target, "cutover_backfill_nested", tmp_path)


def test_resumes_after_a_failure_at_every_step_whose_retry_differs_and_never_replays_the_swap(
    target: CutoverTarget, tmp_path: Path
) -> None:
    run_retry_scenario(target, "cutover_retry", tmp_path)


def test_cuts_over_an_index_granularity_change_and_its_layout_guards_tell_the_tables_apart(
    target: CutoverTarget, tmp_path: Path
) -> None:
    run_retry_scenario(target, "cutover_granularity", tmp_path, GRANULARITY_CHANGE, "layout guards")


def test_cuts_over_a_table_created_with_only_order_by(
    target: CutoverTarget, tmp_path: Path
) -> None:
    run_undeclared_primary_key_scenario(target, "cutover_pk", tmp_path)


# cityHash64 hashes both pairs alike, so the verify step after the copy would miss them.
MISTYPED = "stores a column with another type than the schema declares"


def test_stops_before_it_creates_anything_on_uint32_where_the_schema_says_uint64(
    target: CutoverTarget, tmp_path: Path
) -> None:
    run_refused_at_start_scenario(
        target,
        "cutover_uint",
        tmp_path,
        columns="id UInt32, user_id UInt64, payload String",
        engine=lambda _table: target.engine,
        message=MISTYPED,
    )


BASE: list[dict[str, object]] = [
    {"name": "id", "type": "UInt64"},
    {"name": "user_id", "type": "UInt64"},
    {"name": "payload", "type": "String"},
]


# One table with every type whose stored form or copy differs from what the schema declares:
# stored spellings, curly-quoted Nested fields (#872) and AggregateFunction columns.
def test_cuts_over_a_table_with_types_clickhouse_stores_or_copies_in_another_form(
    target: CutoverTarget, tmp_path: Path
) -> None:
    run_stored_spelling_scenario(
        target,
        "cutover_spelling",
        tmp_path,
        [
            *BASE,
            # ClickHouse stores Decimal64(2) as Decimal(18, 2).
            {"name": "price", "type": "Decimal64(2)"},
            {"name": "maybe_price", "type": "Decimal64(2)", "nullable": True},
            {"name": "prices", "type": "Array(Decimal64(2))"},
            {"name": "pair", "type": "Tuple(a Decimal128(4), `b c` INT)"},
            {
                "name": "n",
                "type": "Nested(“a b” UInt8, “x\\y” String, "
                "“c,d” Enum8(\u2018in-progress\u2019 = 1))",
            },
            # defaultValueOfTypeName fails for this type on ClickHouse 26.3 (ClickHouse#102403),
            # and so does the default of an omitted column: the DEFAULT expression lets the
            # scenario insert without it.
            {
                "name": "last",
                "type": "AggregateFunction(argMax, LowCardinality(String), DateTime)",
                "default": "fn:arrayReduce('argMaxState', [toLowCardinality('')], [toDateTime(0)])",
            },
            # A hash table, which the copy writes in another order than the table it reads.
            {
                "name": "users",
                "type": "AggregateFunction(uniq, UInt64)",
                "default": "fn:arrayReduce('uniqState', "
                "arrayMap(i -> cityHash64(id, i), range(300)))",
            },
        ],
    )


START_CASES = json.loads(
    (Path(__file__).resolve().parents[2] / "test/fixtures/cutover-start.json").read_text(
        encoding="utf-8"
    )
)


# The snapshot is created AS the table, so it would take the server's state. Every refusal
# stops at statement 1; the UInt32 scenario above shows that the CLI then creates nothing.
# The TS cutover.e2e.test.ts runs the same cases.
@pytest.mark.parametrize("case", START_CASES, ids=[case["name"] for case in START_CASES])
def test_statement_1_checks(target: CutoverTarget, case: dict[str, Any]) -> None:
    database = target.database
    name = create_prefix("py_cutover_start")
    qualified = f"{quote_ident(database)}.{quote_ident(name)}"
    old = table(
        database=database, name=name, engine="MergeTree",
        columns=[*BASE, *case["schemaColumns"]], order_by=["id"],
    )
    new = old.model_copy(update={"primary_key": ["user_id", "id"], "order_by": ["user_id", "id"]})
    start = plan_cutover(
        old_def=old, new_def=new, definitions=[new],
        request=CutoverRequest(database=database, table=name, key=["id"]),
        options=CutoverOptions(copy="migration", old_table="keep", stamp="20261024120000"),
    ).operations[0].sql.rstrip(";")
    db = target.admin
    try:
        db.execute(f"CREATE TABLE {qualified} {case['created']}", case.get("createSettings"))
        wait_for_table(db, database, name)
        if case["refusal"] is None:
            assert len(db.query(start).rows) == 1
        else:
            with pytest.raises(DatabaseError, match=re.escape(case["refusal"])):
                db.query(start)
    finally:
        db.execute(f"DROP TABLE IF EXISTS {qualified} SYNC")
