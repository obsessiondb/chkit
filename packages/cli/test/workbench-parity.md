# Workbench acceptance checklist

Compare workflows against `obdb-platform@3962b40`. Console paths below start at
`apps/console/src/features/workbench/`. Service paths start at
`packages/feature-workbench-router/src/services/`. Local modules live in `packages/ui/src/`.

Run `chkit ui` in Chromium on a fixed loopback port with fresh browser storage.
Use disposable ClickHouse data for writes, cancellation and query replay.

## How the Workbench fits in the monorepo

| Location | Responsibility |
|---|---|
| `packages/cli/src/bin/chkit.ts` | Dispatches `ui` before project config, plugin and migration loading. Dynamically imports `@chkit/ui` only for this command. |
| `packages/ui/src/bin.ts` and `index.ts` | The single `chkit-ui` bin lets Bun resolve `bunx @chkit/ui`. Both launchers use `runWorkbench` for help, port validation and the loopback server. |
| `launch.ts`, `server.ts` and `prefill.ts` | A one-time launch opens a prefilled tab when a ClickHouse endpoint is set in the environment. The printed address always opens a manual connection. |
| `packages/ui/package.json` and `tsconfig.build.json` | TypeScript builds the server and bin. Bun bundles browser dependencies into one script. The package ships the script, HTML and CSS alongside the server. It has no runtime dependencies or CLI import. |
| `packages/ui/src/workbench.ts` | Owns drafts, history, connection and the page's Effect scope. Closing the page interrupts active work, destroys CodeMirror and releases grid dialogs. SQL and credentials go straight to ClickHouse. |
| `chrome.ts`, `explorer.ts`, `tabs.ts`, `queries.ts` | Theme and sidebar controls, expandable columns, page-local navigation, per-draft execution, logs and grid lifetimes. |
| `databases.ts`, `plan.ts`, `problems.ts` | Effect UI owns database reads and retry, plan expansion and copying, and failure inspection. The picker query service captures credentials outside its model and cache keys. User SQL runs only on explicit actions. |
| `client.ts`, `catalog.ts`, `monitor.ts` | Effect transport, schema checks, tagged errors, interruptible catalog refreshes, query progress and cancellation receipts. |
| `editor.ts`, `grid.ts`, `library.ts`, `objects.ts`, `project.ts` | Typed adapters for CodeMirror and the DOM grid, manual browser storage, table inspection, schema review and local files. These controls still use imperative browser APIs. |
| `packages/ui/src/test/`, `packages/cli/src/test/ui.test.ts`, `packages/cli/test/workbench-browser.cjs` | Bun unit tests, Effect UI scenes, the packed Bun executable, CLI loopback behavior and the opt-in Chromium flow. |

Turbo builds `@chkit/ui` before the CLI through the CLI's `workspace:*` dependency. The fixed group in `.changeset/config.json` and the pending `browser-workbench` changeset cover both launchers. The normal publisher in `scripts/manual-release.ts` enumerates public workspaces and resolves that dependency to the release version via `scripts/workspace-deps.ts`.

For the first public release, follow the package-owner setup in `AGENTS.md` before the release PR is merged. The npm owner must bootstrap the package and configure GitHub Actions trusted publishing for `obsessiondb/chkit`, workflow `release-publish.yml`, environment `release`, with **Allow npm dist-tag**. Bare public `bunx @chkit/ui` needs a published version on `latest`. A successful local pack test does not establish npm ownership or publish anything.

## Comparison with the old SQL workbench

The comparison uses source and the Workbench screenshot in `changelogs/assets/live-chat-support/workbench-error-help.png` at `obdb-platform@3962b40`. The console’s light palette, shared dark tokens, and SQL colors come from `packages/ui/src/styles/globals.css:78–167` and `packages/ui-sql-editor/src/editor-theme.ts:9–42,150–172`. CHKit starts in light mode and offers an in-memory dark toggle. The local header omits the hosted account rail. The checks below describe the CHKit side.

| Workflow | In CHKit UI | Difference and old source |
|---|---|---|
| Connection and restoration | Direct browser HTTP, environment prefill or manual entry, explicit Connect and local saves. Reload starts at the connection form with no open tabs. | Intentional. The console uses a service proxy and automatically restores local tabs, selection and database per service. See `api/client.ts:18–33`, `state/store.ts:38–76` and `utils/storage.ts:116–154`. |
| Tabs and navigation | Query, table, edit, create table and create database tabs. Reselect to focus, rename inline, use browser history and close to the left or welcome screen. | Up to ten SQL drafts. History holds opaque IDs for open tabs only. No URL-seeded SQL or persisted state. Changing databases closes object tabs and clears output. See `workbench-page.tsx:58–112`, `tabs/EditorTabs.tsx:131–155` and `state/tabs.ts:76–201`. |
| Explorer and lineage | Expand columns separately from selecting a table. Search, local folders and tags, direct insert and startup dependencies, same-database links. | No shared colors and metadata, multi-table drag or multi-hop materialized-view graph. The old graph infers links from DDL. See `explorer/TreeView.tsx:124–208`, `workbench-metadata-service.ts:79–147` and `table-info-service.ts:246–373`. |
| Editor and settings | CodeMirror, schema and type suggestions, local formatting, bounded per-draft options. | The local settings dialog replaces the console’s inline settings panel. The old editor adds more FROM/JOIN context, comments and categorized functions. It searches server settings and suggests fixes. See `packages/ui-sql-editor/src/autocomplete.ts:308–352,425–458`, `sql/QueryEditor.tsx:56–80,332–352` and `settings-service.ts:15–25`. |
| Validation and plans | Explicit validation, one explain request, collapsible nodes, raw output, copy and previous results. Failed SQL and settings stay inspectable. | No validation on typing, automatic fallback statement or execution on selecting Results. Compare `packages/ui-sql-editor/src/CodeEditor.tsx:99–114`, `sql/QueryEditor.tsx:199–226` and `sql/ExplainResult.tsx:210–235,336–385`. |
| Grid and preview | One local filter on received rows, keyboard inspection, sort, resize and paged preview. | No full type-specific operator set or URL-backed combinations of preview filters. See `utils/column-filters.ts:16–81`, `sql/ResultTable.tsx:11–44` and `table-info/PreviewSubTab.tsx:216–254`. |
| Limits and download | Requests 5,000 rows and 4 MiB with overflow errors. Caps HTTP responses at 8 MiB. Text downloads reuse received data. Binary formats require explicit reruns. | The old service requests 50,000 rows and 10,000,000 bytes with partial output by default. Its download API reruns SQL. No UI caller of `downloadQueryResult` was found at this revision. See `query-service.ts:46–56,170–211,437–488` and `api/query.ts:59–80`. |
| Monitoring | Concurrent runs, per-tab live progress, cancellation and on-demand logs. Replica reads and cluster cancellation remain opt-in. Wait for a running tab to finish before closing it. | The old UI requests logs after a run, shows broader event fields and links into hosted monitoring. See `sql/QueryEditor.tsx:299–311,505–555`, `sql/QueryLogs.tsx:18–90` and `query-service.ts:251–301,336–431`. |
| Schema review | One reviewed statement at a time, selected types and literal defaults. | No multi-edit ALTER batch or general default and partition expressions. See `table-editor/TableEditorTab.tsx:120–152` and `schema-service.ts:81–125,210–316`. |

## Running the checks

Build from the root with `bun run build`. Run the focused suite with
`bun test packages/ui/src/test packages/cli/src/test/ui.test.ts`.
`standalone.test.ts` serves an npm tarball from a temporary loopback registry,
runs bare `bunx @chkit/ui` from an empty directory with a cold cache and
compares all three served assets with the build output.

Run `node packages/cli/test/workbench-env.cjs` to check the environment handoff in Chromium with both built launchers. It uses synthetic credentials, intercepts the desktop opener and mocks ClickHouse. Both browser tests accept the Playwright and Chromium paths described below.

For the opt-in Playwright test against ClickHouse use a disposable ClickHouse HTTP server bound
only to `127.0.0.1:18123`. Allow the origin `http://127.0.0.1:18765`, POST,
OPTIONS and the `x-clickhouse-user`, `x-clickhouse-key` and `content-type`
headers. The test starts the built Node CLI on that origin.

After startup, seed `default.fixture_table (label String)` with one row containing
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
ADD COLUMN and binary reruns. Set `CHKIT_WORKBENCH_FIXTURE_PASSWORD` if
that user's password is nonempty. The test creates a unique `chkit_ui_ddl_fixture_*`
table. Dispose of the fixture after testing. Never use a shared database.

## Verification record

- The redesigned Chromium flow covers the centered form, desktop and 390 px layouts, light and dark themes, welcome actions, inline rename, keyboard navigation, Back and Forward, repeated Explorer selection, retained preview filters, schema drafts and result filters. It runs two queries in separate tabs, permits only one exact initial-ID and user cancellation, checks the other result and verifies its log request. The environment smoke checks both launchers with a synthetic one-use credential.

Checked items combine the Bun and Playwright coverage above with the focused
Chromium checks for this branch. The disposable HTTP server used ClickHouse
26.8. The local 26.3 test stack provided a single-node cluster with Keeper.
Earlier managed CI coverage was limited to the browser catalog and a bounded SELECT.
This pass used only disposable local ClickHouse targets.

- The disposable browser run covered live previews, insert dependencies on a materialized view, journal reads and node cancellation. Separate tests exercised the remaining schema forms on unique disposable objects, including rename, type change, comment and drops.
- Cluster reads and delayed logs worked on one local replica. The restricted account could not read across replicas. The server without Keeper left cluster cancellation unconfirmed. The Effect client on the Keeper stack confirmed interruption from the query log. A separate two-server Chromium run passed the replica checks below. Failover, load-balanced routing and managed cluster privileges remain unverified.
- Slow, denied and empty catalogs, a 500-database picker, cross-database label isolation and the snapshot cutoff used controlled responses. Clipboard verification checked the text passed to a stub. OS clipboard permissions vary.
- The packaged consumer check installed the CLI and its internal dependencies from resolved tarballs outside the checkout. The installed Node CLI, `bun run chkit ui` and cold `bunx @chkit/ui` served identical assets. Each rejected a bad port, an occupied port and POST requests, and released its port on exit.
- Chromium checked a failed statement after editing the draft and resetting settings, including a dropped response. Inspecting its SQL did not replay it. A simulated page exit interrupted both a pending query and its progress poll. Restarting on another port showed an empty library. Restarting on the same origin recovered only manually saved entries.
- Real rows included adjacent UInt64 values above the safe integer range, Decimal128 values differing in the last fractional digit, SQL NULL, empty text, literal null markers and a dotted alias. Checks covered sorting, keyboard inspection, filtered clipboard content and all four local formats in original order.
- The 390 px viewport check covered SQL wrapping, sidebar visibility, result paging, filtering, cell inspection and the export dialog. A delayed catalog response was released after the next refresh and could not replace current column suggestions.

### Additional replica check

1. Use a disposable one-shard, two-replica ClickHouse cluster with Keeper. The check used 26.8.34.13 with the `test/cluster` cluster, node and Keeper configuration. Bind the first node's HTTP port to loopback, allow the fixed UI origin through CORS and set the query log flush interval to 250 ms.
2. Create a uniquely named `ReplicatedMergeTree` table with a `label String` column on `test_cluster`. Insert one synthetic row on the first replica and run `SYSTEM SYNC REPLICA` for the table on the second.
3. In **Monitor → Replicas**, choose `test_cluster`. Run `SELECT hostName(), label FROM clusterAllReplicas('test_cluster', default.<table>)` with the fixture name substituted. Expect one copy on each of two distinct hosts.
4. Replace `label` with `sleep(3)`, wait for cluster progress and cancel. Check the initial query ID and user on the cancellation request, then confirm exception 394 for that ID in **Query logs**. Dispose of the stack.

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
