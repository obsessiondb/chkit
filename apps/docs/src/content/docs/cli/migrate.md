---
title: "chkit migrate"
description: "Apply pending migration files to ClickHouse."
sidebar:
  order: 4
---

Applies pending migration SQL files to your ClickHouse instance. Supports plan-only mode, interactive confirmation, destructive operation safety, checksum verification, and recovery from failed migrations.

## Synopsis

```
chkit migrate [flags]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--apply` | boolean | `false` | Apply pending migrations without prompting |
| `--execute` | boolean | `false` | Alias for `--apply` |
| `--allow-destructive` | boolean | `false` | Approve [destructive operations](#destructive-operation-safety) for this run |
| `--retry <migration>` | string | — | Resume a [failed migration](#failed-migrations) after editing its file; completed statements are skipped. Takes effect with `--apply` or interactive confirmation |
| `--abandon <migration>` | string | — | Reset a failed migration so the next apply runs it from statement 1. Preview with `--json`; cannot be combined with `--retry`, `--table`, or `--allow-destructive` |
| `--mark-applied <migration>` | string | — | Record that the statement which stopped with `async_outcome_unknown` ran, so the next apply [continues after it](#recording-an-unknown-outcome). Previews without `--apply` |
| `--mark-not-applied <migration>` | string | — | Record that the statement which stopped with `async_outcome_unknown` did not run, so the next apply [runs it again](#recording-an-unknown-outcome). Previews without `--apply` |
| `-t`, `--table <selector>` | string | — | Scope migrations to those affecting matching tables |
| `--break-lock <claim>` | string | — | Release the [migrate lock](#concurrent-runs) claim of a run that is no longer running, then take the lock |
| `--cancel-lock-queries` | boolean | `false` | Cancel [tracked statements of a stopped run](#cancelling-a-stopped-runs-queries) before recovery; requires `--apply --break-lock <claim>` |
| `--setting <name=value>` | string[] | — | Send a ClickHouse [query setting](#query-settings) with each migration statement. Repeatable, or comma-separated |

Global flags documented on [CLI Overview](/cli/overview/#global-flags).

## Behavior

### Plan vs execute

Use `chkit migrate --json` to preview pending migrations. Plain `chkit migrate` prompts for confirmation in an interactive terminal and prints the plan in [CI](#ci--non-interactive-detection). After reviewing the SQL, pass `--apply` (or `--execute`) to run it.

### View replacements

For generated [`CREATE OR REPLACE VIEW`](/schema/dsl-reference/#creation-modes) statements, the TypeScript CLI and updated generated runners require an unused name or an ordinary view, including on retry. Review `schemaWarnings` in the CLI preview. Resolve name collisions or restore metadata access and apply again. If clearing the attempt fails, inspect the journal and [cleanup SQL](#destructive-operation-safety) before retrying.

On a single server, the CLI also checks manual statements beginning with `CREATE OR REPLACE` for ordinary views, including `DEFINER` and `SQL SECURITY` clauses. Quote names containing dots with backticks. Three-part names are unsupported. Generation rejects `ON CLUSTER` for view replacements. For unmarked manual `ON CLUSTER` SQL the CLI warns and proceeds without checking targets.

**Serialize DDL and verify the target on every host.** An unchecked replacement can overwrite a populated table or materialized view. Direct SQL, chkit-py, replacements inside `EXECUTE AS` and those after `PARALLEL WITH` bypass the check.

### Manual schema changes

In TypeScript, review [schema warnings](#manual-sql-warnings) for pending manual SQL, including [empty migrations filled in by hand](/cli/generate/#empty-mode). Compare the indicated statements with the schema and snapshot. Run [`chkit drift`](/cli/drift/) after applying.

Before recreating a table from an older TypeScript snapshot, run `chkit drift` to check for a missing sampling key or column TTL. A replacement table only includes declared ones. Copy the intended [`sampleBy`](/schema/dsl-reference/#sampling-in-typescript) or [column `ttl`](/schema/dsl-reference/#ttl-string--sqlfragment-optional) from a separate `chkit pull`, review `chkit generate --dryrun`, then generate and apply the migration.

The scan covers common `CREATE`, `DROP`, `RENAME` and structural `ALTER` statements, including database drops and renames. It excludes user-defined functions and database creates and alters. Review edits with `-- operation:` markers, unusual SQL and plugin rewrites manually. The scan covers the whole file even on resume.

### Clauses lost in a rebuild

In TypeScript, the preview and `--apply` warn when pending migrations drop [clauses without a schema field](/cli/drift/#live-clauses-without-a-schema-field) because they recreate a table, view, projection or column, or change the query of a materialized view whose columns have comments (before ClickHouse 26.10). To keep a clause, edit the migration file before applying: add the `ALTER TABLE` statement that sets it after the change, or for a projection put the settings in its `ADD PROJECTION`. The warning stays, because chkit does not look for your edit. The warnings cover the migrations chkit generates and common manual SQL. Review unusual SQL yourself, and clauses that a pending migration adds and a later one drops. In `--json`, the entry in [`schemaWarnings`](#manual-sql-warnings) lists the clauses as `lostClauses`.

### CI / non-interactive detection

The CLI detects non-interactive contexts when any of these conditions are true:

- `CI=1` or `CI=true` environment variable is set
- stdin is not a TTY
- stdout is not a TTY

### Destructive operation safety

Migration files containing `risk=danger` operations (such as `DROP TABLE` or `DROP COLUMN`) require explicit approval:

- **Interactive mode**: the CLI prompts for confirmation
- **Non-interactive / CI mode**: `--allow-destructive` must be passed, or `safety.allowDestructive` must be `true` in config. Otherwise the command exits with code 3.
- **JSON mode**: exits with code 3 and includes details about blocked operations

Keep each generated `-- operation:` marker directly above its statement. A valid marker supplies the risk only for a matching operation on a single object. Hand-written or appended destructive statements, including drops, `TRUNCATE` and `DETACH`, also require approval.

For marked view replacements and initial table loads, destructive `-- before-retry:` cleanup requires approval even if the operation is `safe` or `caution`.

Each destructive operation includes a warning code, reason, impact description, and recommendation:

| Warning code | Operation |
|-------------|-----------|
| `drop_table_data_loss` | `DROP TABLE` |
| `table_recreate_data_loss` | `DROP TABLE` + `CREATE TABLE` recreate from a structural change (`engine` / `orderBy` / `primaryKey` / `partitionBy` / `uniqueKey`) — all rows lost, table recreated empty |
| `drop_column_irreversible` | `DROP COLUMN` |
| `drop_view_dependency_break` | `DROP VIEW` / `DROP MATERIALIZED VIEW` |
| `destructive_operation_review_required` | Other destructive operations |

### Query settings

Use `--setting <name=value>` for per-run ClickHouse settings without editing migration files.

The main use is a `DROP TABLE` that the server refuses because the table is larger than `max_table_size_to_drop` (50 GB by default). On a managed service there is no shell access to create the `force_drop_table` flag file, so lift the limit for the run:

```sh
chkit migrate --apply --allow-destructive --setting max_table_size_to_drop=0
```

A refused statement leaves the migration [in progress](#failed-migrations), so re-running with the setting resumes it at the `DROP`. Use `max_partition_size_to_drop=0` for a large `DROP PARTITION`.

Settings apply to migration statements, barriers and retry SQL. Journal access and progress polling use separate settings. Supply the database and credentials in [`clickhouse` config](/configuration/overview/). HTTP parameters such as `query_id` and `session_id` are invalid here.

HTTP migration writes default to `async_insert=0` and `wait_for_async_insert=1`. Overriding these can record a migration before its rows are stored. The CLI warns on stderr even with `--json`.

`--setting` takes precedence over `ch_` or `clickhouse_setting_` values in `clickhouse.url`. Plugin connections use only `--setting` overrides. [Async operations](#async-operations-modeasync) enforce additional wait settings. A statement's own `SETTINGS` clause still applies.

```text
Warning: --setting overrides what every migration write sets by default: wait_for_async_insert=0 (an asynchronous INSERT can be journaled as applied before its rows are stored).
```

`--setting profile=<name>` cannot change these two insert settings. Journal writes always use the defaults. If profile constraints conflict with either the migration or journal settings, `--apply` stops with `insert_settings_fixed`.

### Server index granularity

Except for `--abandon`, a [MergeTree index granularity](/configuration/overview/#mergetree-index-granularity-clickhouseindexgranularity) mismatch stops `migrate` before checksum verification. The check is skipped if the server cannot supply the default.

### Checksum verification

Before applying, the CLI verifies SHA-256 checksums of all previously-applied migrations against the files on disk. If any file has been modified since it was applied, the command aborts with exit code 1.

### Failed migrations

A failure leaves the migration **in progress**. Completed statements remain applied. Resolve the cause and run `chkit migrate --apply` to resume at the first unfinished statement. For [async operations](#async-operations-modeasync), check the previous attempt's outcome before retrying.

:::caution
Only edit a migration if no environment has applied it. Otherwise, correct the failing environment and rerun the unchanged file.
:::

- **No statement marked `started` or `completed`** — The edited file runs from statement 1. After an [abandon](#abandoning-a-failed-migration), previously applied statements can run again.
- **A statement marked `started` or `completed`** — Restore the original file, [retry the edit](#retrying-a-failed-migration) or abandon the partial run. The error lists your options.

```
Migration 20260929001110_funnel-model.sql has in-progress journal state for checksum 7808…, but the current file checksum is 3397…: the file changed after some of its statements had run.
  Resume with the edited file (completed statements are skipped): chkit migrate --apply --retry 20260929001110_funnel-model.sql
  Or discard the partial run, so the next apply starts the file over: chkit migrate --apply --abandon 20260929001110_funnel-model.sql
  Or restore the original file content and re-run chkit migrate --apply.
```

If an upgrade or plugin rewrite changes statement boundaries or SQL in an unchanged file, `statement_split_changed` stops the resume. Restore the original release and plugin behavior to finish the migration, or [abandon the partial run](#abandoning-a-failed-migration).

### Retrying a failed migration

```sh
chkit migrate --apply --retry 20260929001110_funnel-model.sql
```

Pass the filename with or without `.sql`, or its path. Preview with `--json` without `--apply`. Retry records the edited checksum and resumes at the first unfinished statement. Subsequent runs can use `chkit migrate --apply`.

- Preserve completed statements and potentially running async statements in place, including their SQL and `-- operation:` type and key. Only comments and whitespace outside strings may change. Keep inline `FORMAT` data intact. If statements share a marker, retain them all.
- For older journal entries without fingerprints, verify the SQL yourself. `unmarkedCompletedStatements` counts completed statements without markers. `positionOnlyCompletedStatements` counts those also missing fingerprints.
- If a previous async attempt with different SQL is running, wait for it or use `KILL QUERY` and check its effects. For rejected edits, restore the original statements or [abandon the partial run](#abandoning-a-failed-migration).
- Retry only affects changed, in-progress files in scope with executable SQL. See [JSON reasons](#plan-mode-with---retry-and-an-empty-migration) for no-op results. A missing file is an error.

### Abandoning a failed migration

```sh
chkit migrate --abandon 20260929001110_funnel-model.sql --json   # preview
chkit migrate --abandon 20260929001110_funnel-model.sql --apply  # reset
```

`--abandon` resets progress without running migration SQL. It works even if the file was deleted or the snapshot has conflicts. Use `--json` to preview, `--apply` to reset or confirm interactively.

The report lists the statements that completed. They **stay applied** in ClickHouse, and the next apply runs them again with the rest of the file:

- A [strict create](/schema/dsl-reference/#creation-modes) fails if the object still exists. A completed [`CREATE TABLE AS SELECT`](/schema/dsl-reference/#initial-load-from-a-select) also stops replay if the destination still exists, even with the default `IF NOT EXISTS`. If a later statement failed, use [`--retry`](#retrying-a-failed-migration) instead of abandoning to resume there and keep the earlier results. After `--abandon`, even `--retry` starts at statement 1.
- Check that each statement is safe to repeat. A table recreate drops the table again, including any rows written since. An `INSERT ... SELECT` adds its rows again. A column's `REMOVE DEFAULT`, `REMOVE MATERIALIZED` or `REMOVE TTL` fails because the column no longer has that expression. Remove unsafe statements from the file before replay. The destructive-operation check asks again for destructive statements.
- A data load can undo its earlier run with a `-- before-retry:` line instead. The line runs only when the statement keeps its position and its `-- operation:` type and key, so adding a marker to a load after the abandon does not help.
- An async statement that was interrupted may still be running on the server. The report prints its `query_id`; wait for the query to finish or run `KILL QUERY WHERE query_id = '…'`. A killed statement can still have applied effects (an ALTER's mutation keeps running; check `system.mutations`), so reconcile what it applied before you apply the migration again.

To regenerate, delete the abandoned file and restore `chkit/meta/snapshot.json` from git to its state before generation. Run `chkit generate`, check repeated statements for replay safety and run `chkit drift` after applying to catch any omitted changes.

`--abandon` fails when the journal has no in-progress state for the migration, or when the migration is already applied.

### Recording an unknown outcome

For [`async_outcome_unknown`](#async-operations-modeasync), verify what reached ClickHouse before choosing **one** of the following commands. Then run `chkit migrate --apply`.

```sh
chkit migrate --mark-applied 20260929001110_funnel-model.sql --apply      # it ran
chkit migrate --mark-not-applied 20260929001110_funnel-model.sql --apply  # it did not run
chkit migrate --apply
```

- `--mark-applied` records the statement as completed: the next apply continues after it.
- `--mark-not-applied` records it as failed, as `--abandon` does: the next apply runs its `-- before-retry:` SQL, when it has one, and submits it again. Use it once nothing the attempt applied is left, or when its before-retry SQL removes it.
- Unlike `--abandon`, the other statements keep their records: the statements recorded as completed do not run again.

Marking requires one unresolved async statement in an in-progress migration. If the attempt is running, wait for it or use `KILL QUERY` and verify the result. For `mark_refused`, apply again if chkit can resolve the outcome. If multiple attempts are unresolved, fingerprints are missing or the file lacks the rejected SQL (including plugin rewrites), reconcile all effects before [abandoning](#abandoning-a-failed-migration).

Without `--apply` they only report the statement (`--json` prints it as `mark`, below). They run no migration SQL, take the [migrate lock](#concurrent-runs) to write the journal, and cannot be combined with each other, `--abandon`, `--retry`, `--table`, `--allow-destructive` or `--cancel-lock-queries`.

### Empty migrations

Add SQL to each empty or comment-only file or delete it. Interactive and `--apply` runs stop before applying anything (exit 1). Plan-only runs list empty files (`emptyMigrations` in JSON) and exit 0.

### Backfill assertions

Mark a SQL guard with `assert_backfill` to verify that a data backfill completed before later statements run:

```sql
-- operation: assert_backfill key=table:analytics.events:backfill risk=caution
SELECT throwIf(countIf(format_version < 3) > 0, 'Complete the event backfill first')
FROM analytics.events;
```

If the assertion throws, complete the backfill and run `chkit migrate --apply` to resume at the assertion.

### Journal

Each migration has one row in the `_chkit_migrations` journal table in ClickHouse:

- `name` — the migration filename
- `applied_at` — time of the last change to the row
- `checksum` — SHA-256 hash of the file content
- `chkit_version` — the CLI version that wrote the row
- `migration_completed` — `true` once every statement has run
- `operations` — the progress of each statement (`completed`, `failed`, or `started`) while the migration runs
- `operation_fingerprints` — SQL fingerprints for checking statements on resume and retry

The journal lives in `clickhouse.database`. Override its name with `CHKIT_JOURNAL_TABLE`. Use `FINAL` when reading it directly to see the latest progress for each migration. `--abandon` requires `INSERT` access.

The first write to an older journal adds `operation_fingerprints` if the user has `ALTER` access. Otherwise synchronous migrations continue with a warning on stderr. [Async migrations](#async-operations-modeasync) require the column. Before upgrading, run a migration with a user who can alter the journal or run `ALTER TABLE <database>.<journal> ADD COLUMN IF NOT EXISTS operation_fingerprints Array(String) DEFAULT []` (include `ON CLUSTER` in cluster mode).

### Concurrent runs

Concurrent writes to the same journal stop with `migrate_locked`. The error identifies the lock holder.

```
Another chkit migrate run holds the migrate lock on analytics._chkit_migrations:
  claim 3f1c…: pid 70784 on host ci-runner-7 (chkit 0.2.0), started 2026-11-11T09:03:01.959Z; last heartbeat 11s ago, free in 109s unless renewed
```

Plan runs, `status` and `check` take no lock and need no write access.

- If the journal changes after the preview (`journal_changed`), review a fresh plan. For `migrate_lock_lost`, check for running statements before resuming.
- Ctrl-C stops new work. A synchronous statement finishes and is recorded. An async query continues on the server. A clean stop releases the lock and exits 130. A second Ctrl-C or a 30-second timeout forces an immediate exit and leaves the claim in place.
- After a crash, the next run can release a claim whose last heartbeat is over 120 seconds old after watching it for 65 seconds without change.

What the lock does not cover:

- Losing the lock does not cancel submitted work. An interrupted synchronous statement can run again. A paused process may still send a request when it resumes.
- While the database in `clickhouse.database` does not exist yet, there is no journal to hold the lock: a first run that creates the database takes none, and says so on stderr.
- Serialize runs manually when using clients without locking or `CHKIT_MIGRATE_LOCK=off`. If locking cannot be verified (`migrate_lock_unverifiable`), use `CHKIT_MIGRATE_ASYNC_WITHOUT_LOCK=1` with locking disabled only after ruling out concurrent runs. Otherwise two processes can submit the same statement.

To free the lock of a run you know has stopped, without waiting for it to expire, pass the claim from the error: `chkit migrate --apply --break-lock 3f1c…`. It releases only that claim and takes the lock; when another run holds the lock by then, it stops with `migrate_locked` as usual. Breaking the claim of a run that is still running lets both runs apply statements until that run's next renewal.

### Cancelling a stopped run's queries

After stopping the old CLI process, use `--cancel-lock-queries` with its claim to recover the data loads it left running on the server:

```sh
chkit migrate --apply --break-lock 3f1c… --cancel-lock-queries
```

Each statement it covers is a synchronous `INSERT` whose before-retry SQL replaces the same table with an empty copy of itself:

```sql
-- operation: sql_statement key=statement:0 risk=caution
-- before-retry: CREATE OR REPLACE TABLE analytics.events AS analytics.events
INSERT INTO analytics.events SELECT * FROM analytics.events_frozen;
```

Recovery cancels tracked queries and waits up to 30 seconds for them to stop on every replica. Retry recovery if any remain. `TRUNCATE` cannot isolate the replacement from a running insert and does not qualify.

What recovery requires:

- A declared cluster covering every server that can receive migration writes. Set it in `clickhouse.cluster`. chkit verifies stable server UUIDs and the SQL user across that cluster; an unavailable replica or a changed identity stops recovery.
- A `SharedMergeTree` target (ObsessionDB or ClickHouse Cloud), or a plain `MergeTree` target on one declared server, in an `Atomic` or `Shared` database, with no materialized views reading from it. `CREATE TABLE` and `DROP TABLE` on each target, directly or through a role.
- `VALUES`, literal or `numbers`/`numbers_mt` expressions, or a simple `INSERT SELECT` from one named `MergeTree`, `ReplicatedMergeTree` or `SharedMergeTree` source table. The source must stay frozen. Each statement needs its own target, no source may be another statement's target, and the journal can be neither.
- Per-query settings limited to `max_threads`, `max_insert_threads`, `max_block_size`, `max_insert_block_size`, `min_insert_block_size_rows`, `min_insert_block_size_bytes` and `async_insert=0`.

Keep schema DDL separate and restore the original SQL before recovery. The complete selected files must qualify, including statements not yet run. Async statements, views, joins, CTEs, inline `SETTINGS` and arbitrary migration hooks prevent cancellation.

Recovery blocks ordinary apply until all tracked statements complete. If recovery crashes, resume with the claim named in the error. A recreated table with an unrecognized UUID stops recovery.

If a statement cannot complete, `chkit migrate --abandon <migration> --apply` releases that migration and restarts it on the next apply, including its before-retry replacement. Abandoning requires the same cluster access and waits up to 30 seconds for recorded queries to stop on every replica. If it cannot verify that they stopped, recovery stays active.

When the recovering CLI was killed, its claim keeps the [migrate lock](#concurrent-runs) until its lease expires, so `--abandon` alone stops with `migrate_locked`. Stop that CLI, then pass its claim, which the `migrate_locked` error names:

```sh
chkit migrate --abandon 20260929001110_funnel-model.sql --apply --break-lock 3f1c…
```

Limits:

- Stop the old CLI first. The replace fences only statements already bound to the old table. Any request that reaches the server after the replace writes to the new table: one from an old CLI that is still running, a delayed or retried request, an async insert queue, or a `Distributed` or `Buffer` table in front.
- The replace removes every row in the target, including rows other writers had inserted.
- Anything keyed by the old table UUID, such as cache pins, does not follow the new table.
- Run one recovery per table at a time.

Untracked runs cannot be cancelled. Tracking can fail if the journal write fails or the user cannot read every replica. `CHKIT_MIGRATE_QUERY_TRACKING=off` disables tracking, the recovery barrier check and `--cancel-lock-queries`.

:::caution
`--break-lock` alone releases only the lock claim; it cancels nothing.
:::

### Multi-replica targets

On a multi-replica cluster (`clickhouse.cluster` or `default`), `migrate` reads journal and async status across replicas and waits for DDL to propagate. If the cluster is missing, inaccessible or has a single replica, reads use the local replica. For replica-local journals, [pin migration commands to one replica](/schema/dsl-reference/#databases).

A propagation timeout after 30 seconds leaves the statement completed with `lastError` set to `executed; waiting for the change to reach every replica`. Restore replica health and run `chkit migrate --apply` to repeat the wait without replaying the statement.

ObsessionDB keeps a `Memory` table only on the server that created it, so after 5 seconds `migrate` accepts one server and names it. The same applies to `Log`, `TinyLog`, `StripeLog`, `Set`, `Join` and `Buffer` tables. Queries, `drift` and `check` on another server do not find the table; use a MergeTree engine for data every query must see.

On any target, a column change may time out if ClickHouse accepted the statement but the definition still differs. Check the named field and repair the column before resuming. ObsessionDB [ignores changes to an `EPHEMERAL` default](https://github.com/obsessiondb/chkit/issues/285).

### Table scoping

The `--table` flag filters pending migrations to those containing operations targeting the matched tables. Migration SQL files are parsed for `-- operation:` comment markers to determine which tables they affect.

**Unmarked files are included** with a warning (`undeterminedMigrations` in JSON). To scope a manual migration, add `-- operation: <type> key=table:<db>.<table> risk=<risk>` markers.

### Plugin hooks

The `onBeforeApply` plugin hook runs before each migration is executed and can transform the SQL statements. The `onAfterApply` hook runs after successful execution.

### Async operations (`mode=async`)

Long-running data operations — large `INSERT ... SELECT` loads, backfills — can be marked async so chkit submits the query without blocking on its HTTP response and polls server-side for progress. Add `mode=async` to the statement's `-- operation:` marker:

```sql
-- operation: load_table_data key=table:default.hits risk=caution mode=async
INSERT INTO default.hits SELECT * FROM s3(...);
```

Place the marker on its own line immediately before the statement. If several markers precede a statement, the last one counts. Missing or unknown modes default to synchronous execution.

:::caution
Finish async migrations and stop all older clients before changing releases. A previous attempt can remain active or have an unknown outcome. Repeating cleanup or resubmitting a load can lose or duplicate rows.
:::

**Requirements**

- Enable query logging for the migration user and grant access to `system.processes` and `SELECT ON system.query_log` on every replica. Ensure the [journal](#journal) has `operation_fingerprints`.
- Configure `clickhouse.cluster` to cover every server behind a load balancer. Recovery of an unsent attempt needs access to every journal replica. For a non-replicated journal this requires an explicitly configured single-server cluster.
- Keep the [migrate lock](#concurrent-runs) enabled. If the run created the database and stopped with `async_needs_lock`, run `chkit migrate --apply` again.

**Progress and recovery**

Progress appears every five seconds on stderr with `--json`. A client timeout or lost response does not establish whether the query ran. Run `chkit migrate --apply` to resume after an interruption. In chkit-py, allow up to 15 seconds for a pending connection and 30 seconds for a write before the lock is released.

- A known running attempt resumes monitoring. A confirmed success counts as completed. If the request was never sent, the next run submits it without retry cleanup.
- If an outcome read failed, restore replica connectivity or permissions and rerun. If a previous attempt is still running and cannot be resumed, wait for it or stop it and inspect its effects.
- For unresolved `async_outcome_unknown`, check the target data, DDL and `system.mutations` on every replica. A failed statement may have applied partially, and background work can continue. [Record the outcome](#recording-an-unknown-outcome) before retrying. Editing the SQL, changing the mode or supplying cleanup SQL cannot resolve an unknown outcome.

**Async DDL and mutations**

For statements other than `SELECT` and `INSERT`, chkit overrides profile and flag values to wait for work to finish. It sets `mutations_sync=2`, `alter_sync=2`, `distributed_ddl_task_timeout=-1` and `distributed_ddl_output_mode='throw'`. For `DELETE FROM` it overrides a supplied `lightweight_deletes_sync` with `2`. Avoid overriding waits in the statement's `SETTINGS`. If the profile forbids these settings, use synchronous mode after reconciling any previous attempt.

An unavailable replica can interrupt a mutation or replicated DDL wait (`replication_wait_for_inactive_replica_timeout` defaults to 120 seconds for replicated DDL). `ON CLUSTER` waits until the host returns or the query is stopped. In multi-shard `Replicated` databases, check mutations on other shards separately because they may still be queued.

**Retry cleanup**

For a `SELECT` or `INSERT` rejected before execution, or an abandoned attempt, chkit runs `-- before-retry:` SQL before resubmission. Put the line directly after the marker. **Only truncate a target whose entire contents can be discarded.**

```sql
-- operation: load_table_data key=table:default.hits risk=caution mode=async
-- before-retry: TRUNCATE TABLE default.hits
INSERT INTO default.hits SELECT * FROM s3(...);
```

Synchronous statements run cleanup after a failed or interrupted attempt. A guard that throws blocks the retry. Cutovers use this to prevent a second `EXCHANGE TABLES` from reversing the swap.

### Insert barriers (`mode=barrier`)

Use `mode=barrier` with a single `SELECT` over `system.processes` returning `query_id`. `WITH ... SELECT` and `FROM ... SELECT` are accepted. Invalid barriers block all pending migrations (exit 1, `barrier_not_select`).

The barrier checks every second until the inserts running at its start finish across the cluster. New inserts do not extend the wait. After 10 minutes the error lists remaining IDs. Run `chkit migrate --apply` to start a fresh wait.

Before every `exchange_tables` statement, and at a cutover's first step, `migrate` reads `system.query_log` on every replica and stops when asynchronous inserts with `wait_for_async_insert = 0` reached one of the tables in the last 10 minutes: ClickHouse drops the buffered rows of such an insert when its table is swapped, and the writer is never told. A user who cannot read `system.query_log` gets a warning instead.

## Examples

**Preview pending migrations:**

```sh
chkit migrate --json
```

**Apply in CI:**

```sh
chkit migrate --apply --json
```

**Apply with destructive operations allowed:**

```sh
chkit migrate --apply --allow-destructive
```

**Drop a table larger than `max_table_size_to_drop`:**

```sh
chkit migrate --apply --allow-destructive --setting max_table_size_to_drop=0
```

**Scope to a specific table:**

```sh
chkit migrate --apply --table analytics.events
```

**Resume a failed migration after editing it:**

```sh
chkit migrate --apply --retry 20260929001110_funnel-model.sql
```

**Discard the partial run of a failed migration:**

```sh
chkit migrate --abandon 20260929001110_funnel-model.sql --apply
```

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Success (or no pending migrations) |
| 1 | Error: checksum mismatch on applied migrations, a pending migration without executable statements or with a `mode=barrier` statement that is not a `SELECT`, a failed statement, or a rejected `--retry` / `--abandon` request |
| 3 | Destructive operations blocked |

## JSON output

### Plan mode

```json
{
  "command": "migrate",
  "schemaVersion": 1,
  "mode": "plan",
  "scope": { "enabled": false },
  "pending": ["20260604104251_add_column.sql", "20260604105133_create_index.sql"]
}
```

### Manual SQL warnings

`chkit migrate --json` and `chkit migrate --apply --json` include `schemaWarnings` only when the scan finds a possible schema change. Before execution, `--apply --json` also prints the advice and planned locations to stderr, so they remain visible if a statement fails and stdout contains only the error envelope. The field also appears on empty-file and destructive-operation blocks when applicable. The statement number counts executable statements from 1 within the file. The operation contains only recognized keywords.

```json
{
  "command": "migrate",
  "schemaVersion": 1,
  "mode": "plan",
  "scope": { "enabled": false, "matchedTables": [], "matchCount": 0 },
  "pending": ["20260604104251_manual.sql"],
  "schemaWarnings": [
    {
      "migration": "20260604104251_manual.sql",
      "statement": 2,
      "operation": "ADD COLUMN",
      "message": "Manual SQL may cause schema drift. Check that the schema definitions and snapshot reflect the intended change."
    }
  ]
}
```

### Plan mode with `--retry` and an empty migration

```json
{
  "command": "migrate",
  "schemaVersion": 1,
  "mode": "plan",
  "scope": { "enabled": false },
  "pending": ["20260929001110_funnel-model.sql", "20260930090000_backfill.sql"],
  "emptyMigrations": ["20260930090000_backfill.sql"],
  "retry": {
    "action": "resume",
    "migration": "20260929001110_funnel-model.sql",
    "previousChecksum": "7808…",
    "checksum": "3397…",
    "totalStatements": 16,
    "completedStatements": 4,
    "resumeAtStatement": 5,
    "unmarkedCompletedStatements": 0,
    "positionOnlyCompletedStatements": 0
  }
}
```

When `--retry` has no effect, `retry` is `{ "action": "none", "migration": "…", "reason": "…" }`, with `reason` one of `already_applied`, `not_in_scope`, `empty_migration`, `not_in_progress`, or `checksum_unchanged`. The execute payload, and the payload of a run with nothing pending (`"pending": []`), carry the same `retry` object.

### Successful execution

```json
{
  "command": "migrate",
  "schemaVersion": 1,
  "mode": "execute",
  "scope": { "enabled": false },
  "applied": [
    { "name": "20260604104251_add_column.sql", "appliedAt": "2025-06-15T10:30:00.000Z", "checksum": "a1b2c3..." }
  ]
}
```

### Checksum mismatch error

```json
{
  "command": "migrate",
  "schemaVersion": 1,
  "mode": "execute",
  "scope": { "enabled": false },
  "error": "Checksum mismatch detected on applied migrations",
  "checksumMismatches": [
    { "name": "20260604090000_init.sql", "expected": "abc123...", "actual": "def456..." }
  ]
}
```

### Empty migrations blocked

```json
{
  "command": "migrate",
  "schemaVersion": 1,
  "mode": "execute",
  "scope": { "enabled": false },
  "error": "Pending migrations contain no executable statements. Add SQL statements to each file or delete it.",
  "emptyMigrations": ["20260930090000_backfill.sql"]
}
```

### Destructive operations blocked

```json
{
  "command": "migrate",
  "schemaVersion": 1,
  "mode": "execute",
  "scope": { "enabled": false },
  "error": "Blocked destructive migration execution. Re-run with --allow-destructive or set safety.allowDestructive=true after review.",
  "destructiveMigrations": ["20260605112000_drop_old_table.sql"],
  "destructiveOperations": [
    {
      "migration": "20260605112000_drop_old_table.sql",
      "type": "drop_table",
      "key": "default.old_table",
      "risk": "danger",
      "warningCode": "drop_table_data_loss",
      "reason": "...",
      "impact": "...",
      "recommendation": "...",
      "summary": "..."
    }
  ]
}
```

### Abandon

In JSON mode, without `--apply`, `mode` is `plan` and nothing changes; with `--apply`, it is `execute`. `operations` is the progress of each statement before the reset. `completedStatements` also counts statements that completed before an earlier `--abandon`: their `lastError` reads `abandoned via chkit migrate --abandon (was completed)`, and abandoning again keeps it.

```json
{
  "command": "migrate",
  "schemaVersion": 1,
  "mode": "execute",
  "scope": { "enabled": false },
  "abandon": {
    "migration": "20260929001110_funnel-model.sql",
    "checksum": "7808…",
    "completedStatements": 1,
    "operations": [
      { "operationIndex": 0, "operationKey": "table:analytics.events", "operationType": "alter_table_add_column", "queryId": "", "status": "completed", "startedAt": "2026-09-29 00:11:10.120", "finishedAt": "2026-09-29 00:11:10.180", "lastError": "" },
      { "operationIndex": 1, "operationKey": "view:analytics.funnel", "operationType": "create_view", "queryId": "", "status": "failed", "startedAt": "2026-09-29 00:11:10.240", "finishedAt": "2026-09-29 00:11:10.260", "lastError": "Unknown table expression identifier 'analytics.funnel_steps' …" }
    ]
  }
}
```

### Mark

`--mark-applied` and `--mark-not-applied` print the stopped statement's record before the change as `mark.operation`; `mode` is `plan` without `--apply` (nothing changes) and `execute` with it.

```json
{
  "command": "migrate",
  "schemaVersion": 1,
  "mode": "execute",
  "scope": { "enabled": false },
  "mark": {
    "migration": "20260929001110_funnel-model.sql",
    "outcome": "not-applied",
    "operation": { "operationIndex": 1, "operationKey": "table:analytics.events", "operationType": "load_table_data", "queryId": "3f1c…", "status": "started", "startedAt": "2026-09-29 00:11:10.240", "finishedAt": null, "lastError": "submitted under its own query id; a retry reads its outcome from system.query_log" }
  }
}
```

### Errors

A failure that stops the command prints the standard error envelope:

```json
{
  "command": "migrate",
  "schemaVersion": 1,
  "ok": false,
  "error": {
    "code": "in_progress_checksum_mismatch",
    "message": "Migration 20260929001110_funnel-model.sql has in-progress journal state for checksum 7808…"
  }
}
```

| Code | When |
|------|------|
| `in_progress_checksum_mismatch` | The file of an in-progress migration changed after some of its statements ran, and `--retry` was not given for it |
| `statement_split_changed` | [Recorded statements differ](#failed-migrations) after an upgrade or plugin change |
| `barrier_not_select` | A pending migration marks a statement `mode=barrier` that is not a `SELECT` ([insert barriers](#insert-barriers-modebarrier)); nothing was applied |
| `retry_mismatch` | `--retry`: a statement that completed, or an async statement that may still be running, no longer matches the edited file (position, marker or SQL), or the edit left fewer statements with a marker that a completed statement shares |
| `migration_not_found` | `--retry` names a file that is not in the migrations directory |
| `migration_not_in_progress` | `--abandon`, `--mark-applied`, `--mark-not-applied`: the journal has no in-progress state for the migration |
| `migration_already_applied` | `--abandon`: the migration is already applied |
| `mark_refused` | [Marking an unknown outcome](#recording-an-unknown-outcome) is unavailable for this migration |
| `migrate_locked` | Another run holds the [migrate lock](#concurrent-runs); nothing was applied |
| `migrate_lock_lost` | A claim was released or its heartbeat could not be confirmed |
| `migrate_lock_unverifiable` | The lock claim could not be verified |
| `migrate_cancellation_failed` | Recovery was unsupported, could not be verified or was interrupted; the recovery barrier remains until a run with `--cancel-lock-queries` completes it |
| `async_outcome_unknown` | An [async attempt](#async-operations-modeasync) may still be running or its result is uncertain |
| `async_attempt_unfenced` | The [journal](#journal) lacks `operation_fingerprints`. No statement of this migration ran |
| `async_needs_lock` | Execution stopped before an async statement because the [lock](#concurrent-runs) was unavailable |
| `insert_settings_fixed` | Profile constraints conflict with [insert settings](#query-settings). Nothing ran |
| `journal_changed` | Another run changed the journal between the plan and the lock in a way the plan does not cover; nothing was applied |
| `invalid_usage` | `--abandon` combined with `--retry`, `--table`, or `--allow-destructive`; `--mark-applied` or `--mark-not-applied` combined with each other or another recovery flag; or an empty migration name |

Other failures, such as a statement that ClickHouse rejects, use the code `error`.

## Per-migration metadata

Migration files can declare optional metadata in the leading comment header. `chkit migrate` reads these keys and uses them to inform the user before the migration runs.

| Key | Effect |
|-----|--------|
| `log` | Printed to stdout immediately before the migration is applied. Use it to flag long-running or risky operations. |

Example header:

```sql
-- chkit-migration-format: v1
-- log: Loading the full ClickBench dataset (~100M rows). Expected duration: 3-5 minutes.
-- generated-at: ...
-- ...

INSERT INTO default.hits SELECT * FROM s3(...);
```

When the migration is listed (plan mode and as part of `--apply`):

```
Pending migrations: 1
- 20260525133130_load_clickbench_data.sql
    Loading the full ClickBench dataset (~100M rows). Expected duration: 3-5 minutes.
```

In `--apply` mode the log line is also re-printed immediately before each migration is executed, so the message stays close to the related work in CI logs:

```
  Loading the full ClickBench dataset (~100M rows). Expected duration: 3-5 minutes.
Applied: 20260525133130_load_clickbench_data.sql
```

Keep `-- key: value` comments together at the top of the file. Blank lines are allowed. Unknown keys are ignored.

## Related commands

- [The migration workflow](/guides/migration-workflow/) — the full generate → commit → migrate loop, and hand-written migrations
- [`chkit generate`](/cli/generate/) — produce migration files from schema changes
- [`chkit status`](/cli/status/) — check migration state without applying
- [`chkit check`](/cli/check/) — CI gate that evaluates pending migrations and checksums
