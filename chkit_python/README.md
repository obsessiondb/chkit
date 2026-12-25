# chkit-py

The beta Python implementation of [chkit](https://chkit.obsessiondb.com) — a
ClickHouse schema management and migration toolkit, written in strict,
imperative Python. Its API and CLI behavior may change between releases.

## Install

```sh
pip install chkit-py
chkit --help
```

The package is named `chkit-py` on PyPI; the import name is `chkit`.

## Design

Schema objects are frozen Pydantic v2 models. See the [Python Core API](https://chkit.obsessiondb.com/python/core-api/).

## Layout

```
src/chkit/
  core/          Schema DSL, diff engine, planner, SQL rendering, validation
  clickhouse/    ClickHouse client wrapper
  cli/           Typer-based CLI (init, generate, migrate, status, check, drift)
```

## Quickstart

In a fresh project:

```sh
chkit init                           # scaffold clickhouse.config.py + example schema
chkit generate --name init           # diff schema vs snapshot -> writes migrations/*.sql
chkit migrate --apply                # apply pending, journal in ClickHouse _chkit_migrations
chkit status                         # show applied / pending counts
chkit check --strict                 # CI gate (pending, drift, checksum)
chkit drift                          # snapshot vs live database diff
```

`clickhouse.config.py` reads its credentials from `os.environ.get(...)` by
default. Set `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`,
`CLICKHOUSE_DB` (or override directly in the config).

## TypeScript parity

Both CLIs use the same ClickHouse migration journal. Before sharing a project,
check [snapshot compatibility](https://chkit.obsessiondb.com/python/overview/#interoperability-with-typescript-chkit)
and [TypeScript-only features](https://chkit.obsessiondb.com/python/overview/#differences-from-the-typescript-version).
In particular, extending a sorting key in Python recreates the table and **drops existing rows**.

## Development

The repository's `bun run verify` runs the Python lint, type check, tests and
wheel build through [uv](https://docs.astral.sh/uv/) (dependencies pinned in
`uv.lock`, Python version in `.python-version`). To run them directly:

```sh
git clone https://github.com/obsessiondb/chkit
cd chkit
bun run infra:up    # local ClickHouse test stack (Docker)
cd chkit_python
uv run --locked --extra dev pytest
uv run --locked --extra dev mypy src tests tests_cluster
uv run --locked --extra dev ruff check src tests tests_cluster
bash scripts/build.sh   # sdist + wheel, twine check, wheel smoke test
```

Tests under `tests/test_*_parity.py` and `tests/test_sql_validation_e2e.py`
are direct ports of the TS suites in
`packages/core/src/*.test.ts`. The E2E tests target the local test stack
(`http://localhost:$CHKIT_TEST_PORT`, default 8123, started by `bun run infra:up`) unless
`CLICKHOUSE_URL` or `CLICKHOUSE_HOST` is set; a remote target also needs
`CLICKHOUSE_PASSWORD`.
