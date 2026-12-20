# Workbench acceptance checklist

Compare workflows against `obdb-platform@3962b40`. Console paths below start at
`apps/console/src/features/workbench/`. Service paths start at
`packages/feature-workbench-router/src/services/`. Local modules live in `packages/cli/src/ui/`.

Run `chkit ui` in Chromium on a fixed loopback port with fresh browser storage.
Use disposable ClickHouse data for writes, cancellation and query replay.

## Running the checks

Build from the root with `bun run --cwd packages/cli build`. The normal CLI
suite includes the `ui*.test.ts` transport, server, SQL, storage and grid tests.
For the opt-in Playwright test use a disposable ClickHouse HTTP server bound
only to `127.0.0.1:18123`. Allow the origin `http://127.0.0.1:18765`, POST,
OPTIONS and the `x-clickhouse-user`, `x-clickhouse-key` and `content-type`
headers. The test starts the built Node CLI on that origin.

Seed `default.fixture_table (label String)` with one row containing
`synthetic sample`. Provide a disposable `workbench` user with password
`fixture-password`, `readonly=2` and SELECT access to the fixture and
system metadata in the default and system databases. Leave the default
journal absent. Use the existing Playwright installation or set
`CHKIT_WORKBENCH_PLAYWRIGHT_MODULE` and `CHKIT_WORKBENCH_CHROMIUM` to
the module path and browser executable. Run from the repository root.

```sh
node packages/cli/test/workbench-browser.cjs --read-only
node packages/cli/test/workbench-browser.cjs
```

The second command also cancels a query and verifies DDL refusal before
connecting as the fixture's writable default user for CREATE TABLE,
ADD COLUMN and binary reruns. It creates a unique `chkit_ui_ddl_fixture_*`
table. Dispose of the fixture after testing. Never use a shared database.

## Verification record

Checked items combine the Bun and Playwright coverage above with the focused
Chromium checks for this branch. The disposable HTTP server used ClickHouse
26.8. The local 26.3 test stack provided a single-node cluster with Keeper.
Managed CI coverage was limited to the browser catalog and a bounded SELECT.

- The disposable browser run covered live previews, insert dependencies on a materialized view, journal reads and node cancellation. Separate tests exercised the remaining schema forms on unique disposable objects, including rename, type change, comment and drops.
- Cluster reads and delayed logs worked on one local replica. The restricted account could not read across replicas. The server without Keeper left cluster cancellation unconfirmed. The Effect client on the Keeper stack confirmed interruption from the query log. A genuinely distributed service and failover remain unverified.
- Slow, denied and empty catalogs, a 500-database picker, cross-database label isolation and the snapshot cutoff used controlled responses. Clipboard verification checked the text passed to a stub. OS clipboard permissions vary.
- The production bundle uses the experimental Effect HTML renderer for the plan tree and raw toggle. Compared with a text-only plan, this added about 174 kB minified. The CodeMirror state and DOM table controls stay outside that renderer. ClickHouse requests and monitoring use Effect independently.

## Connect and browse

- [x] Check that SQL goes directly to ClickHouse and that reload clears credentials, drafts, history and results. Hosted authentication and the console proxy are outside scope.
- [x] Switch databases and refresh the explorer. Deny a switch and check that the original target stays selected. Exercise loading, empty, retry and stale responses (`database-switcher.tsx`, `explorer/TreeView.tsx`).
- [x] Inspect columns, insert a quoted name, review the definition and open sample SQL without losing a draft. Filter, sort and page the 50-row preview (`table-info/TableInfoTab.tsx`, `table-info/PreviewSubTab.tsx`).
- [x] Inspect direct insert and load dependencies in `objects.ts`. Follow same-database links one hop at a time. The console’s `table-info-service.ts` also traverses upstream and downstream materialized views.
- [x] Save SQL explicitly, organize tables and queries with folder paths and tags, search with `folder:` and `tag:`, reload, edit and remove. Check table labels stay scoped to the endpoint origin and database. `library.ts` uses browser storage without importing console state (`utils/storage.ts`, `explorer/TreeView.tsx`).

## Edit and execute

- [x] Switch drafts, resize panes, complete schema names, format SQL, undo, and run a selection or whole draft with Ctrl/⌘+Enter. Restore history without execution (`tabs/EditorTabs.tsx`, `sql/CodeEditor.tsx`, `sql/QueryEditor.tsx`).
- [x] Apply and reset per-draft time, thread, memory, row and join-null settings. The searchable list is curated. The console’s `sql/SettingsPanel.tsx` searches a wider server catalog.
- [x] Check that only explicit **Validate** sends `EXPLAIN SYNTAX`. Inspect the **Explain** tree and switch to raw output. `plan.ts` uses Effect HTML for this view. `client.ts` uses Effect for requests (`query-service.ts`, `sql/ExplainResult.tsx`).
- [x] Check progress, throughput, memory trend, peak and estimated scan. Cancel only the active ID. Inspect delayed summaries and denied logs. Opt into replica scope separately and reject a cluster task acknowledgement alone as cancellation proof (`sql/LiveQueryStats.tsx`, `sql/QueryLogs.tsx`, `query-service.ts`).
- [x] Resize and sort columns, filter received rows, inspect cells, switch to JSON and copy a page. Distinguish zero rows from zero matches and limit failures (`sql/ResultTable.tsx`).
- [x] Export all received rows in original order as CSV, TSV, JSON or JSONEachRow without another request. Require separate confirmation for eligible read-only Parquet or Avro reruns. Check 5,000-row, 4 MiB result and 8 MiB response limits (`query-service.ts`, `grid.ts`).

## Change schemas and inspect a CHKit project

- [x] Preview a database and a multi-column table with engine, keys, defaults and comments. Preview individual column edits. Check target confirmation for rename, type changes and drops. Editing a preview input must invalidate approval (`database-creator/DatabaseCreatorTab.tsx`, `table-creator/TableCreatorTab.tsx`, `table-editor/TableEditorTab.tsx`).
- [x] Check read-only refusal and explicit apply on a disposable target. The form supports selected types and literal defaults. It applies one statement per review and leaves project files and the journal unchanged.
- [x] In **Monitor**, inspect visible object totals and the latest 100 journal entries. Check missing or inaccessible journals and a custom journal name (`monitor.ts`).
- [x] In **Project**, open a local SQL file without executing it. Compare a v1 snapshot’s tables in the active database by exact column name and type. Check missing or invisible tables, extra columns, invalid files and the 5,000-column cutoff (`project.ts`). Use `chkit drift` for full schema comparison.
