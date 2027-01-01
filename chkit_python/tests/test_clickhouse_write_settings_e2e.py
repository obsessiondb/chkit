from __future__ import annotations

from collections.abc import Iterator

import pytest

from chkit.clickhouse.client import ClickHouseClient
from chkit.core.model import ChxResolvedClickHouseConfig
from tests.e2e_testkit import create_prefix, quote_ident, resolve_live_env


def _config(username: str, password: str) -> ChxResolvedClickHouseConfig:
    env = resolve_live_env()
    return ChxResolvedClickHouseConfig(
        url=env.clickhouse_url,
        username=username,
        password=password,
        database=env.clickhouse_database,
        secure=env.clickhouse_url.startswith("https:"),
    )


@pytest.fixture
def admin() -> Iterator[ClickHouseClient]:
    env = resolve_live_env()
    with ClickHouseClient.connect(_config(env.clickhouse_user, env.clickhouse_password)) as client:
        yield client


def test_a_statement_is_no_asynchronous_insert_under_a_fire_and_forget_profile(
    admin: ClickHouseClient,
) -> None:
    env = resolve_live_env()
    prefix = create_prefix("write_settings_py")
    user = f"{prefix}user"
    password = "Pw-767-write-settings"
    table = f"{quote_ident(env.clickhouse_database)}.{quote_ident(f'{prefix}t')}"
    try:
        admin.execute(f"CREATE TABLE {table} (id UInt64) ENGINE = MergeTree ORDER BY id")
        admin.execute(
            f"CREATE USER {quote_ident(user)} IDENTIFIED BY '{password}' SETTINGS "
            "async_insert = 1, wait_for_async_insert = 0, "
            "async_insert_use_adaptive_busy_timeout = 0, async_insert_busy_timeout_max_ms = 30000"
        )
        admin.execute(f"GRANT SELECT, INSERT ON {table} TO {quote_ident(user)}")
        with ClickHouseClient.connect(_config(user, password)) as client:
            client.execute(f"INSERT INTO {table} VALUES (1)")
            # A buffered insert would wait out the profile's 30 s flush timeout.
            after_execute = client.query(f"SELECT toString(count()) AS n FROM {table}").rows
            client.insert(f"{prefix}t", [{"id": 2}], database=env.clickhouse_database)
            after_insert = client.query(f"SELECT toString(count()) AS n FROM {table}").rows
            client.submit(f"INSERT INTO {table} VALUES (3)")
            after_submit = client.query(f"SELECT toString(count()) AS n FROM {table}").rows
        assert after_execute == [{"n": "1"}]
        assert after_insert == [{"n": "2"}]
        assert after_submit == [{"n": "3"}]
    finally:
        admin.execute(f"DROP USER IF EXISTS {quote_ident(user)}")
        admin.execute(f"DROP TABLE IF EXISTS {table} SYNC")


def test_a_write_into_a_table_that_turns_on_async_inserts_waits_for_the_flush(
    admin: ClickHouseClient,
) -> None:
    # A table's own async_insert makes an INSERT asynchronous even with async_insert = 0.
    env = resolve_live_env()
    prefix = create_prefix("write_settings_table_py")
    user = f"{prefix}user"
    password = "Pw-790-write-settings"
    table = f"{quote_ident(env.clickhouse_database)}.{quote_ident(f'{prefix}t')}"
    try:
        admin.execute(
            f"CREATE TABLE {table} (id UInt64) ENGINE = MergeTree ORDER BY id "
            "SETTINGS async_insert = 1"
        )
        admin.execute(
            f"CREATE USER {quote_ident(user)} IDENTIFIED BY '{password}' SETTINGS "
            "wait_for_async_insert = 0, "
            "async_insert_use_adaptive_busy_timeout = 0, async_insert_busy_timeout_max_ms = 3000"
        )
        admin.execute(f"GRANT SELECT, INSERT ON {table} TO {quote_ident(user)}")
        with ClickHouseClient.connect(_config(user, password)) as client:
            client.execute(f"INSERT INTO {table} VALUES (1)")
            after_execute = client.query(f"SELECT toString(count()) AS n FROM {table}").rows
            client.submit(f"INSERT INTO {table} VALUES (2)")
            after_submit = client.query(f"SELECT toString(count()) AS n FROM {table}").rows
        assert after_execute == [{"n": "1"}]
        assert after_submit == [{"n": "2"}]
    finally:
        admin.execute(f"DROP USER IF EXISTS {quote_ident(user)}")
        admin.execute(f"DROP TABLE IF EXISTS {table} SYNC")
