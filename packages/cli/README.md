# chkit

**ClickHouse schema management in TypeScript, with Python support in beta.**

chkit is an open-source CLI for defining ClickHouse schemas in code, generating SQL migrations, and checking schema drift. Keep definitions and migration files in your repository, review the SQL before applying it, and verify the live database from the terminal or CI.

[Get started](https://chkit.obsessiondb.com/getting-started/) · [First-schema tutorial](https://chkit.obsessiondb.com/tutorials/first-schema/) · [Documentation](https://chkit.obsessiondb.com)

## TL;DR

**Define → generate → preview → migrate → check.** TypeScript schemas use `@chkit/core`. Python support is in beta and uses [`chkit-py`](https://pypi.org/project/chkit-py/), with the same migration SQL, snapshots, and ClickHouse journal.

## Features

- **Schema as code** — Define tables, views, materialized views, and dictionaries with ClickHouse-native types and options.
- **Migration generation** — Diff definitions against the previous snapshot and generate timestamped SQL migrations with rename metadata.
- **Migration risk checks** — Review risk levels and approve destructive operations before applying them.
- **Drift detection** — Compare the schema snapshot against a live ClickHouse instance to catch out-of-band changes.
- **CI gate** — Run `chkit check` to fail builds on pending migrations, checksum mismatches, or schema drift.
- **TypeScript codegen** — Generate row types and optional Zod schemas with `@chkit/plugin-codegen`.
- **Schema pulling** — Import a live ClickHouse schema into local files with `@chkit/plugin-pull`.
- **Data backfill (beta)** — Run checkpointed SQL backfills for data migrations with `@chkit/plugin-backfill`.
- **JSON output** — Use `--json` for scripting and automation.

## Install

```sh
bun add -d chkit @chkit/core
```

Install both packages: the CLI runs commands, and `@chkit/core` provides the schema DSL and config helpers imported by TypeScript projects.

## First migration

Initialize the config and starter schema:

```sh
bunx chkit init
```

Set `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, and `CLICKHOUSE_PASSWORD` for your ClickHouse instance or ObsessionDB service. Edit the starter definition in `src/db/schema/example.ts` to match the intended table, then run the schema workflow:

```sh
# Generate SQL from the schema definitions
bunx chkit generate --name create-events

# Review chkit/migrations/*.sql, then preview pending migrations
bunx chkit migrate --json

# Apply the reviewed migrations
bunx chkit migrate --apply

# Verify migration state and the live schema
bunx chkit status
bunx chkit check
```

Without `--apply`, JSON mode only prints the pending migration plan. Commit the schema definitions, migration files, and `chkit/meta/` together. Repeat the workflow after changing a definition, and use `chkit drift` for a detailed schema comparison.

All commands support `--json` for machine-readable output and `--config <path>` for a custom config file. The [first-schema tutorial](https://chkit.obsessiondb.com/tutorials/first-schema/) includes a complete definition, database setup, queries, and a schema change.

## Python (beta)

Python support is in beta. Install the Python implementation and initialize a project:

```sh
pip install chkit-py
chkit init
```

Use Python schema modules and `clickhouse.config.py`, then run the same `generate`, `migrate`, `status`, `drift`, and `check` commands. See the [Python overview](https://chkit.obsessiondb.com/python/overview/).

## Requirements

- **Node.js 22+ or Bun 1.3.5+** for TypeScript config and schemas. Python projects require **Python 3.11+** and `chkit-py`.
- **ClickHouse 24.x or newer**, self-hosted or managed. Some schema features are version-gated; see [ClickHouse compatibility](https://chkit.obsessiondb.com/guides/clickhouse-compatibility/).

## Plugins

| Plugin | Description |
| --- | --- |
| [`@chkit/plugin-codegen`](https://www.npmjs.com/package/@chkit/plugin-codegen) | Generate TypeScript row types and Zod schemas |
| [`@chkit/plugin-pull`](https://www.npmjs.com/package/@chkit/plugin-pull) | Pull a live schema into local definitions |
| [`@chkit/plugin-tinybird`](https://www.npmjs.com/package/@chkit/plugin-tinybird) | Import a Tinybird project as a chkit schema and typed queries |
| [`@chkit/plugin-backfill`](https://www.npmjs.com/package/@chkit/plugin-backfill) | Run checkpointed SQL backfills for data migrations (beta) |
| [`@chkit/plugin-sync`](https://www.npmjs.com/package/@chkit/plugin-sync) | Sync API data into ClickHouse with journaled checkpoints (beta) |
| [`@chkit/plugin-obsessiondb`](https://www.npmjs.com/package/@chkit/plugin-obsessiondb) | Keep one schema for ObsessionDB and regular ClickHouse |

Register plugins in `clickhouse.config.ts`. See the [plugin documentation](https://chkit.obsessiondb.com/plugins/overview/) for setup.

## AI agent skill

Install the schema skill for AI coding assistants:

```sh
npx skills add obsessiondb/chkit --skill chkit
```

See [Agent skills](https://chkit.obsessiondb.com/ai-agents/) for supported tools and setup.

## Versioning and releases

chkit is pre-1.0: the public API is still evolving, and releases may contain breaking changes. Pin versions for reproducible installs.

- All publishable packages release in lockstep. Install matching versions of `chkit`, `@chkit/core`, and plugins.
- The supported public API is the CLI, `@chkit/core`, and `@chkit/plugin-*`. `@chkit/clickhouse` and `@chkit/codegen` are internal packages.
- At 1.0, chkit will follow SemVer with breaking changes in major releases.

## chkit Sync (beta)

We're also building **chkit Sync**, a beta toolkit for syncing data from business applications into ClickHouse. It builds on chkit's schema management and has its own [Sync documentation](https://chkit.obsessiondb.com/sync/).

## License

[MIT](../../LICENSE)

---

The [ObsessionDB](https://obsessiondb.com) team builds and maintains chkit. Connect to its managed ClickHouse service through the `clickhouse` block of the config; [`@chkit/plugin-obsessiondb`](https://www.npmjs.com/package/@chkit/plugin-obsessiondb) keeps one schema valid for ObsessionDB and regular ClickHouse.

### Browser-first workbench prototype

Run `chkit ui --port 4173` and open the loopback URL printed by the CLI.
From the repository root, use `bun run chkit ui --port 4173`. Omit `--port`
to let the operating system choose a free port.
Enter the ClickHouse HTTP(S) endpoint, database, and a scoped user. The CLI
serves static files only. The browser sends SQL to ClickHouse directly, so the
endpoint must accept the printed origin and the ClickHouse authentication
headers in its CORS preflight. Use HTTPS for non-loopback targets. Credentials
stay in the tab's memory and go directly to the endpoint you entered. The
Workbench uses neither project credentials nor browser storage.

**Switch database** lists up to 500 visible databases on demand. Switching
keeps the SQL drafts and clears the previous results and schema preview.
If listing databases is unavailable, enter a database name when connecting.
Editing the connection fields disconnects the session and requires a fresh login.

The prototype lists up to 500 tables per database, shows columns and table
definitions, keeps up to ten SQL drafts and recent query history in the
current page only, runs a statement, displays up to
1,000 rows and requests server-side cancellation by query ID. It can export
all rows received from the original execution as spreadsheet-safe CSV or JSON
without rerunning SQL. The result is capped at 5,000 rows, with 4 MiB of
server result bytes and an 8 MiB HTTP response limit. Oversized results are
refused rather than exported partially. Use a disposable or appropriately
scoped database identity. Schema changes run directly against ClickHouse
and do not create project migrations.

For the opt-in browser smoke test, build the CLI, start a disposable
ClickHouse HTTP fixture at `127.0.0.1:18123`, and seed
`default.fixture_table (label String)` with `synthetic sample`. Create a
local `workbench` user with password `fixture-password` and read-only access;
the smoke test uses a profile with `readonly=2` so bounded query settings are
accepted. The test switches between `default` and `system` and reads the
database, table and column catalogs. Allow origin `http://127.0.0.1:18765`, POST/OPTIONS and
`x-clickhouse-user,x-clickhouse-key` in the fixture's CORS settings. With
Playwright and Chromium installed, start with the read-only smoke from the
repository root. It tests schema preview without submitting any DDL.

```sh
node packages/cli/test/workbench-browser.cjs --read-only
```

Set `CHKIT_WORKBENCH_PLAYWRIGHT_MODULE` to override the installed module
and `CHKIT_WORKBENCH_CHROMIUM` to override the browser executable.

Live progress polls the selected query ID on the connected node only. The
query itself continues if observability is unavailable or the request lands
on a replica that cannot see it. No cluster-wide grants are needed.

| Workbench area | Prototype scope |
| --- | --- |
| Connection | Browser-direct HTTP(S), manually entered scoped credentials, no legacy auth or relay |
| Explorer | Switch between visible databases, inspect tables, columns and SHOW CREATE. No lineage, tags or folders |
| Query | One run at a time; per-tab drafts and recent SQL in memory; no previous console state or server query logs |
| Progress and cancel | By current query ID on the connected node; no named-cluster assumption or replicated routing guarantee |
| Results and export | Bounded original output, CSV and JSON; no uncapped export, Avro or Parquet |
| Schema | Preview and explicitly apply simple CREATE TABLE and ADD COLUMN on the same connection; arbitrary visual schema edits and migrations are not covered |

Run `node packages/cli/test/workbench-browser.cjs` **only on a disposable
localhost fixture**. This full smoke also cancels a query, verifies rejection
of a schema change by the read-only user, then runs CREATE TABLE and ADD COLUMN
as the fixture's writable default user. Each run creates a uniquely named
`default.chkit_ui_ddl_fixture_*` table that stays in the disposable fixture.
