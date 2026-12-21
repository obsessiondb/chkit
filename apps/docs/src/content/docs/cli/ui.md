---
title: "chkit ui"
description: "Start a local browser workbench for exploring ClickHouse, editing SQL and reviewing schema changes."
sidebar:
  order: 15
---

Start the same local SQL Workbench through the TypeScript CLI or the standalone `@chkit/ui` package. The browser connects directly to ClickHouse.

## Synopsis

```sh
chkit ui [--port <port>]
bunx @chkit/ui [--port <port>]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--port` | integer | `0` | Listen on this port on `127.0.0.1`. Zero selects a free port. |
| `-h`, `--help` | boolean | `false` | Print usage and exit. |

This command runs without a project. It does not read the project config or accept the [global config flags](/cli/overview/#global-flags).

## Behavior

### Connect

When the environment specifies a ClickHouse endpoint, both launchers open a prefilled tab in the default browser. Review the endpoint, database and user, then select **Connect**. The browser waits for this step before contacting ClickHouse.

| Variable | Behavior |
|----------|----------|
| `CLICKHOUSE_URL` | HTTP endpoint. Takes precedence over `CLICKHOUSE_HOST`. |
| `CLICKHOUSE_HOST` | Host with optional port. Uses HTTPS when `CLICKHOUSE_URL` is missing or blank. |
| `CLICKHOUSE_DB` | Database. Defaults to `default`. |
| `CLICKHOUSE_USER` | User. Defaults to `default`. |
| `CLICKHOUSE_PASSWORD` | Password. Defaults to an empty password. |

The printed loopback URL always opens a blank connection form for manual entry. Use it when neither endpoint variable is set or the launcher cannot open a browser. The automatic tab has 30 seconds to claim the connection once. After it loads, take as long as needed to review the target. Editing the endpoint, database or user clears the password. **Clear connection**, **Disconnect** and reload clear the form. Restart the command to prefill again.

Use a scoped account and HTTPS for remote endpoints. Local HTTP works on `127.0.0.1` and `localhost`. Keep credentials and parameters out of the endpoint URL. Credentials stay in page memory and SQL goes directly to ClickHouse. The endpoint must allow the printed origin, POST and OPTIONS, and the `X-ClickHouse-User` and `X-ClickHouse-Key` headers through CORS. Choose a fixed port if the endpoint allows a specific origin.

Select the database name in the top bar to **Switch database**. The picker lists up to 500 visible databases. Filter these names locally. **Retry** repeats only the database listing. If access to `system.databases` is restricted, disconnect and enter the database manually. Connecting reads `system.tables`. Switching databases or disconnecting closes table and schema tabs and clears results and monitoring state. The Workbench asks before discarding edited schema drafts. SQL drafts and session history stay in this page until reload. Review qualified names and the active target before executing a restored draft.

### Navigate the Workbench

After connecting, choose **Open SQL Editor**, **Create Database** or **Create New Table**. The same choices return when the last tab closes. The header shows the connected user, host and database. Use **Explorer** to hide the sidebar or open it on a small screen.

- Select **+** or double-click empty space in the tab strip to open a blank query.
- Double-click a tab title or focus it and press F2 to rename it. Enter saves the title and Escape discards the edit.
- With a tab focused, use Left, Right, Home or End to switch tabs. Browser Back and Forward revisit open tabs in this page without rerunning SQL.
- Select a tab’s close button or press Delete with the tab focused. Closing the active tab selects the tab to its left when available. Closing a tab discards its unsaved work.

### Browse tables

Search the first 500 table names in the active database. Expand the arrow beside a table to see columns from the completion catalog. Select the table name to open its own tab with the engine, size, keys and first 500 columns. Selecting it again returns to the same tab and preserves its current view.

Select a column to insert its quoted name into the last active query or a new draft. **Query** opens a sample query in a new draft. **Edit** opens a separate schema tab for the table.

- **Preview** fetches 50 rows per page plus one to detect the next page. Apply a filter and choose a unique sort key for consistent paging. **Open SQL** opens the displayed query without running it.
- **Definition** requests `SHOW CREATE TABLE`.
- **Lineage** shows up to 500 direct insert and startup dependencies visible in `system.tables`. Select a related object in the current database to follow the dependency. Availability depends on server version and privileges.

### Edit, run and save SQL

Keep up to ten query tabs open. Each tab has its own text, undo history, settings, results and grid filters. Press Ctrl+Enter or ⌘+Enter to run the selection or the whole draft. Press Ctrl+Space to see completions. The editor uses up to 5,000 visible columns and shows their ClickHouse types. Long lines wrap on small screens. **Format** runs locally. **Settings** sets per-draft limits and query options. The server may reject settings for a restricted account.

**Validate** sends `EXPLAIN SYNTAX` for a SELECT or WITH statement. The first click on **Explain** requests the plan, actions and index details. Collapse plan branches, inspect the raw plan or switch between **Results** and **Explain** without another request. In **Explain**, the run shortcut requests a fresh plan. Select **Results** before running the SQL itself. **Copy plan** copies the entire raw plan, including collapsed branches. **View SQL** shows the statement and custom settings behind the displayed output.

After an error, **View failed SQL** shows the submitted text and settings even if the draft has changed. **Query ID** identifies the execution in **Monitor**. Neither action runs SQL. If ClickHouse stops responding, check the query log before running the statement again. Leaving the page stops browser requests and polling. It does not confirm that ClickHouse stopped the query.

**History** holds up to 30 statements of at most 65,536 characters in this page. Opening history or saved SQL creates a new draft without executing it. Reload clears credentials, history, drafts and results.

**Save SQL** (Ctrl+S or ⌘+S) saves a named query in plain text in browser storage for this loopback origin. Use the same port and browser profile to return to the library. Only save SQL safe to share with anyone using that browser profile or serving that origin. Keep credentials and sensitive literals out of SQL. The Workbench checks common credential patterns but cannot identify every secret.

Use the menu beside a table or saved query to set a folder path and comma-separated tags. Search with `folder:Reports` or `tag:daily`. The library holds up to 500 entries. Table labels include the endpoint origin, database and table name. Saved SQL is shared across connections on the same origin. **Remove** deletes only the selected local entry. The Workbench starts without importing old console data.

### Inspect results and export

The Workbench requests limits of 5,000 rows, 4 MiB of result data and 30 seconds from ClickHouse. It rejects HTTP bodies over 8 MiB. The grid supports up to 1,000 columns and 50,000 cells per page. Sort, resize and filter columns locally. Press Enter on a cell to inspect it. Use the arrow keys to navigate and Shift+Left or Shift+Right on a header to resize.

| Action | Data included |
|--------|---------------|
| **Copy page** | Visible rows in grid order, as tab-separated text |
| **CSV**, **TSV**, **JSON**, **JSONEachRow** | All received rows in original order, up to 16 MiB per file, with no new request |
| **Parquet**, **Avro** | A separate read-only execution of eligible SELECT or WITH statements with the same limits |

The grid marks SQL NULL and empty strings separately. The Workbench requests `JSONCompact` with quoted wide integers, decimals and non-finite floats. Restricted accounts may reject these settings. JSON preserves the compact response structure. JSONEachRow keeps dotted aliases as literal keys and requires unique column names. Both formats keep quoted digits as strings and SQL NULL as `null`.

CSV and TSV prefix potential spreadsheet formulas with an apostrophe and write SQL NULL as unquoted `\N`. Empty text is `""` in CSV and a blank field in TSV. TSV escapes backslashes, tabs and line breaks. Use JSON for applications that discard CSV quoting or infer number types.

A binary export requires reviewing the target and SQL and choosing **Run again and download**. A rerun may incur cost or return different data. If a limit is exceeded, narrow the statement before running again.

### Monitor and cancel

Switch tabs while a query runs, or start a query in a different tab. **Logs** shows live progress from `system.processes` for that tab’s query ID and user. Select **Logs** after a run to fetch its execution summary. **Cancel** requests server-side cancellation for that tab alone. Wait for the run to finish before closing its tab, and for all runs to finish before switching databases, disconnecting, applying schema changes or changing replica scope. If cancellation is unconfirmed or the request times out, check the execution before retrying. Query execution can continue after a network failure.

**Monitor** shows execution summaries for this page's last 30 runs from today's and yesterday's `system.query_log`, visible database totals, and the latest 100 migration journal entries. Logs may arrive late. Use **Refresh** to retry. Enter a custom journal table name if the project uses one.

By default, monitoring and cancellation use the connected node. Behind a load balancer, requests may reach different nodes. Selecting a cluster under **Replicas** opts into `clusterAllReplicas` reads and `KILL QUERY ON CLUSTER` for subsequent cancellations. These operations need server support and suitable privileges. A distributed task acknowledgement alone does not confirm cancellation.

### Review schema changes and project files

**Schema changes** builds one statement at a time for creating databases and tables, adding, commenting, renaming or changing columns, and dropping columns or tables. Preview the SQL and target. Renames, type changes and drops also require typing the displayed name. Editing the form invalidates the preview. **Apply reviewed change** sends the statement directly to ClickHouse. The SQL editor runs with the connected account's full privileges and bypasses this form.

**Project** reads a selected local SQL file or v1 snapshot up to 4 MiB. SQL opens in a new draft. Snapshot comparison queries the current database's visible columns and compares names and exact types for snapshot tables. It stops at 5,000 live columns. Use [`chkit drift`](/cli/drift/) for a full schema check. Direct SQL and schema changes leave project files, snapshots and the migration journal unchanged.

## Examples

**Start on a free port**

```sh
chkit ui
```

**Reuse the same local library**

```sh
chkit ui --port 4173
```

**Run without installing chkit**

After `@chkit/ui` is published to npm, run the standalone command from any directory.

```sh
bunx @chkit/ui --port 4173
```

**Run from the chkit repository after `bun install` and `bun run build`**

```sh
bun run chkit ui --port 4173
```

Stop the server with Ctrl+C. Close or reload the browser tab to end its direct connection.

## Exit codes

| Code | Meaning |
|------|---------|
| `0` | Help printed successfully |
| `1` | Invalid arguments or server startup failure |

The server stays running after it prints the URL.

## JSON output

For machine-readable query output, use [`chkit query --json`](/cli/query/#json-output).

## Related commands

- [`chkit query`](/cli/query/) runs SQL through the project connection.
- [`chkit generate`](/cli/generate/) creates migration files from project schemas.
- [`chkit migrate`](/cli/migrate/) applies reviewed migration files.
