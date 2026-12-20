---
title: "chkit ui"
description: "Start a local browser workbench for browsing ClickHouse schemas and running SQL."
sidebar:
  order: 15
---

The TypeScript CLI serves a local Workbench prototype that connects to ClickHouse directly from the browser.

## Synopsis

```sh
chkit ui [--port <port>]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--port` | integer | `0` | Listen on this port on `127.0.0.1`. Zero selects a free port. |
| `-h`, `--help` | boolean | `false` | Print usage and exit. |

This command runs without a project. It does not read the project config or accept the [global config flags](/cli/overview/#global-flags).

## Behavior

### Connect

Open the loopback URL printed by the CLI. Enter the ClickHouse HTTP endpoint, database, user and password. Use HTTPS for remote endpoints. Local HTTP works on `127.0.0.1` and `localhost`.

The endpoint must allow the printed origin, POST and OPTIONS, and the `X-ClickHouse-User` and `X-ClickHouse-Key` request headers through CORS. Choose a fixed port if the endpoint allows a specific origin. Credentials stay in the page's memory and go directly to ClickHouse.

### Explore and run SQL

Open **Switch database** to list up to 500 visible databases. If access to `system.databases` is restricted, enter the database manually when connecting. The explorer lists up to 500 tables in the active database. Selecting a table shows its columns and definition and replaces the current editor contents with a sample query. Select **Run** to execute it.

Switching databases keeps the SQL drafts and session history. It clears results and schema previews. Check the active database and any qualified names in the editor before running a saved statement.

The grid shows up to 1,000 rows. CSV and JSON downloads include all rows received from the same execution. The Workbench requests limits of 5,000 rows and 4 MiB from ClickHouse and refuses HTTP responses over 8 MiB. Progress and cancellation use the query ID on the connected node.

### Schema changes

Use a scoped ClickHouse account. The SQL editor executes statements with that account's privileges. **Schema changes** previews a simple `CREATE TABLE` or `ADD COLUMN` locally. **Apply reviewed change** sends that SQL directly to the displayed target. This does not update project schemas, snapshots or the migration journal.

## Examples

Start on a free port or choose a fixed origin for CORS.

```sh
chkit ui
chkit ui --port 4173
```

Stop the server with Ctrl+C. Reloading the page clears drafts, history and credentials.

## Exit codes

| Code | Meaning |
|------|---------|
| `0` | Help printed successfully |
| `1` | Invalid arguments or server startup failure |

The server stays running after it prints the URL. For machine-readable SQL results, use [`chkit query --json`](/cli/query/#json-output).

## Related commands

- [`chkit query`](/cli/query/) runs SQL through the project connection.
- [`chkit generate`](/cli/generate/) creates migration files from project schemas.
- [`chkit migrate`](/cli/migrate/) applies reviewed migration files.
