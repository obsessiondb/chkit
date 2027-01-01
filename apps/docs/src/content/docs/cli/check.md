---
title: "chkit check"
description: "Run policy checks for CI gates covering pending migrations, checksums, drift, and plugins."
sidebar:
  order: 7
---

Use `check` to gate deployment on migration, drift and plugin checks.

## Synopsis

```
chkit check [flags]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--strict` | boolean | `false` | Fail on pending migrations, checksum mismatches, drift and broken views regardless of config |
| `-t`, `--table <selector>` | string | — | [Scope drift and plugin checks](/cli/overview/#table-scope). An empty match skips the check. |
| `--only-views` | boolean | `false` | [Only try every view](#after-a-deploy), whatever the config. TypeScript only |

Global flags documented on [CLI Overview](/cli/overview/#global-flags).

## Behavior

### Built-in policies

| Policy | Config key | Default | What it checks |
|--------|-----------|---------|----------------|
| Fail on pending | `check.failOnPending` | `true` | Pending migrations exist |
| Fail on checksum mismatch | `check.failOnChecksumMismatch` | `true` | Applied migration files have been modified |
| Fail on drift | `check.failOnDrift` | `true` | Live ClickHouse schema differs from snapshot ([not every property is compared](/cli/drift/#what-drift-does-not-compare)) |
| Fail on extra objects | `check.failOnExtraObjects` | `false` | Objects exist in ClickHouse that are not in your schema |
| Fail on broken views | `check.failOnBrokenViews` | `true` | A view or materialized view no longer works ([details](#broken-views)). TypeScript only |

[Drift](/cli/drift/) reports `extra_object` even on shared databases. Set `check.failOnExtraObjects: true` to count unmanaged objects as drift when chkit owns the whole database. `--strict` leaves this option unchanged.

### Drift evaluation

`check` requires a ClickHouse connection. Without a snapshot, it skips drift even with `--strict`. Check `driftEvaluated` in JSON output. A [MergeTree index granularity](/configuration/overview/#mergetree-index-granularity-clickhouseindexgranularity) mismatch stops the command before policy checks.

### Broken views

A migration that removes or retypes a column can break a view that reads it. The view's own definition is unchanged, so drift stays clean. `check` tries every view and materialized view in the snapshot on the live server and names each broken one with its ClickHouse error. A view missing on the server counts as broken, unless migrations are pending. `--table` does not limit the views. To switch this check off, set `check.failOnBrokenViews: false` and run `check` without `--strict`.

`check` plans each query with `DESCRIBE` and `EXPLAIN`. It never writes to, refreshes or reads the rows of a view. Both do run a view's scalar and `EXISTS` subqueries, including an `IN` subquery inside one. Other `IN` subqueries do not run, with a few exceptions: in an explicit `PREWHERE`, in a condition on a virtual column such as `_part` or on a `system` table, and as `GLOBAL IN` on a distributed table. `check` stops each after its first block, for a MergeTree table typically one granule (8,192 rows) per data part. A slow or paid function called there runs for all these rows. A view's own `SETTINGS` can raise that amount or make every `IN` subquery run. If stopping early could have caused an error, `check` repeats the query without this limit, so these subqueries run in full. Every query has a time limit: 60 seconds, or the user's own limit if that is shorter or locked.

For a materialized view, `check` plans the live query, not the snapshot's, and also fails when the `TO` target lacks one of its output columns: an insert loses the value, and a refresh fails. This includes a `SELECT *` view whose source gained a column: inserts still work, but current ClickHouse versions refuse to create the view again, for example in a new database.

It also fails when ClickHouse cannot convert an output column to the target's type, whatever the value: an `Array` into a `UInt64`, or a `sumState` of a `UInt32` into an `AggregateFunction(sum, UInt64)`. Then every insert or refresh fails.

A view with parameters is planned with the default value of each parameter's type, such as `0` or an empty string. It counts as broken only when a column, table, database or function it uses is missing, which no value avoids. A type that no longer fits is not reported. This works when the parameters only filter or limit the rows: they are used in `WHERE`, `HAVING`, `LIMIT` or `OFFSET`, outside of any function.

When a temporary server condition stops a view, such as a memory limit, a timeout, too many queries or a lost connection, `check` tries it again once all other views are done: after 10 seconds, then after 30 more. No new attempt starts more than two minutes after the first pass.

A view that another object has replaced, such as a table of the same name, is broken. If migrations are pending, it is listed as `not_created` instead.

Some views are listed as not checked:

| Reason | Meaning | Fails the check |
|--------|---------|-----------------|
| `parameterized` | The view needs parameters and uses one in another way: in the `SELECT` list, a join condition, a `WITH` query, a function, a table function or another view with parameters, or as an `Identifier`. Also when the default value caused an error, or the user's profile turns the old analyzer on | No |
| `access_denied` | The user may not read the view, its definition or something it reads, or may not change a setting that its query sets. The error names the missing grant or the setting | Only with `--only-views` |
| `hidden_secret` | A materialized view whose query contains a secret, such as an `encrypt` key or a `remote` password. ClickHouse hides it, so the query cannot be tried | No |
| `not_created` | The view is missing on the server, or another object has its name, and migrations are pending | No |
| `settings_locked` | The user may not change query settings (`readonly = 1`, a locked setting such as `max_threads`, or `max_execution_time` locked at 0) or has `force_data_skipping_indices` set, so no view is tried. `readonly = 2` works | Only with `--only-views` |
| `server_error` | A timeout, memory limit, lost connection, a row limit of the user that `check` may not lift, an external source that is down or rejects its login, or a similar error, which says nothing about the view, also after the new attempts | Yes, as `views_not_checked` |

Known limits:

- Errors that depend on the rows are not detected, such as a view that still converts a column to a number after the column became a `String`. Neither is a `WITH FILL` or `RANGE` window that does not support a column's new type.
- Some outputs that a target cannot store are not detected: one for an `EPHEMERAL` column, a bare `NULL`, a `Nullable(String)` that a refresh writes into an `Array`, one that fits with only one value of `join_use_nulls` while the insert or refresh uses the other, and any output of a view with a subquery that fails, or changes the output's type, when it is stopped early. Before ClickHouse 26.12, neither is any output of a view that uses the old analyzer, through its own `SETTINGS` or the user's.
- On ClickHouse 26.3 and 26.8, `check` accepts a materialized view that turns the old analyzer on in its own `SETTINGS`, reads `merge()` and is not refreshable, although every insert fails.
- A working materialized view can be reported as broken when the user who inserts, or the view's definer, has a setting that changes the type of an output and the user who runs `check` does not. `check` accounts for `join_use_nulls`, unless its user may not change that setting.
- Settings in the profile of the user who runs `check` that make queries fail on purpose, such as `max_rows_to_read_leaf`, can change the result. Use a user without them.
- A view whose own `SETTINGS` raise both `max_rows_to_read` and `max_bytes_to_read` runs its subqueries in full.
- A working view can be reported as broken when a scalar subquery picks a type by name, picks an aggregate function whose result type then conflicts with another expression, picks the database of `merge()` through a `WITH` alias, or picks the table that `merge()` reads and another matching table has a different type for the same column.

#### After a deploy

Run `chkit check --only-views` as the last deploy step. It needs only the snapshot and a connection, and skips pending migrations, checksums, drift and plugins, so they cannot decide the result. It ignores `check.failOnBrokenViews`, counts a missing view as broken and cannot be combined with `--table`.

It also fails when the user may not read a view (`access_denied`), because that view was not tried. Give the user the grant, or the right to change the setting, that the error names. In general, the user needs `SELECT` on each view and on what it reads, `SHOW COLUMNS` on each materialized view and its target, and `dictGet` on the dictionaries. Views listed as `parameterized` do not fail it, but a view with parameters that the user may not read can be listed as `access_denied`, which does.

```
Check status: failed
Broken views: 1 (14 checked)
- analytics.daily_totals: Unknown expression identifier `amount` in scope SELECT sum(amount) AS total FROM analytics.events.
Views not checked: 1
- analytics.events_by_column: parameterized
Failed checks: broken_views
```

With `--json`, the output has `ok`, `failedChecks` and `views`.

### Plugin check integration

Plugins can register `onCheck` hooks that return findings with severity levels. If a plugin check has `evaluated: true`, `ok: false`, and at least one finding with `severity: 'error'`, it adds `plugin:<name>` to the list of failed checks.

Built-in plugins that integrate with check:
- [Codegen plugin](/plugins/codegen/#ci--check-integration) — checks generated type freshness
- [Backfill plugin](/plugins/backfill/#target-safety-and-ci) — checks pending backfill state

### Schema warnings

`check` reports the snapshot's schema warnings, such as a [quoted string default](/cli/generate/#quoted-string-defaults), as `Warning:` lines and in the `warnings` array of `--json` output. Schema warnings are advisory.

### CI gate pattern

Run `chkit check --strict --json` and gate deployment on the [exit code](#exit-codes).

### Migration data-copy warnings

`check` reports [data-copy warnings](/cli/generate/#migration-data-copy-warnings) for pending migrations.

## Examples

**Run all checks with defaults:**

```sh
chkit check
```

**Strict mode:**

```sh
chkit check --strict
```

**JSON output for CI:**

```sh
chkit check --json
```

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | All checks pass |
| 1 | One or more checks failed |

## JSON output

```json
{
  "command": "check",
  "schemaVersion": 1,
  "strict": false,
  "policy": {
    "failOnPending": true,
    "failOnChecksumMismatch": true,
    "failOnDrift": true,
    "failOnBrokenViews": true
  },
  "ok": false,
  "failedChecks": ["pending_migrations", "broken_views", "plugin:codegen"],
  "pendingCount": 2,
  "checksumMismatchCount": 0,
  "drifted": false,
  "driftEvaluated": true,
  "driftReasonCounts": {},
  "driftReasonTotals": { "total": 0, "object": 0, "table": 0 },
  "views": {
    "checked": 14,
    "broken": [
      { "view": "analytics.daily_totals", "error": "Unknown expression identifier `amount` in scope SELECT sum(amount) AS total FROM analytics.events." }
    ],
    "notChecked": [{ "view": "analytics.events_by_column", "reason": "parameterized" }]
  },
  "plugins": {
    "codegen": {
      "evaluated": true,
      "ok": false,
      "findingCodes": ["codegen_stale_output"]
    }
  },
  "warnings": []
}
```

`views` is present when the view check runs. Each `notChecked` entry includes `view` and `reason`. It also includes an `error` message unless the reason is `parameterized` or `hidden_secret`.

Possible values for `failedChecks`:
- `pending_migrations` — pending migrations exist
- `checksum_mismatch` — applied migration checksums don't match
- `schema_drift` — live schema differs from snapshot
- `broken_views` — a view no longer works
- `views_not_checked` — a server error, or with `--only-views` a missing access right, left a view without a result
- `plugin:<name>` — a plugin check reported an error

## Related commands

- [`chkit status`](/cli/status/) — view migration state details
- [`chkit drift`](/cli/drift/) — inspect drift details
- [`chkit migrate`](/cli/migrate/) — apply pending migrations to resolve check failures
