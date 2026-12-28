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

A migration that removes or retypes a column can break a view that reads it. The view's own definition is unchanged, so drift stays clean. `check` tries every view and materialized view in the snapshot on the live server, four at a time, and names each broken one with its ClickHouse error. A view missing on the server counts as broken, unless migrations are pending. `--table` does not limit the views. To switch this check off, set `check.failOnBrokenViews: false` and run `check` without `--strict`.

`check` plans each query with `DESCRIBE (SELECT …)` and `EXPLAIN`. It never writes to, refreshes or reads the rows of a view. ClickHouse does run a view's scalar and `IN` subqueries, and `check` stops each one after its first rows. It repeats an attempt without that limit only when the shortened subquery could have caused the error, for at most 60 seconds or the user's own limit. After that, the view is listed as `server_error` with both errors.

For a user who cannot change these settings (`readonly = 1` or a locked setting) or uses the old analyzer, `check` plans the view's stored query with `view(…)`, which never runs scalar subqueries. It then names the view with the error, but not other views that read it, so it misses a break in a view outside your schema. It also misses a view that can't convert a source column's new type, such as `Nullable` through a `JOIN`, or whose join keys no longer have a common type. The old analyzer also misses errors inside `IN` subqueries, a removed enum value and an unsupported `FINAL`.

For a materialized view, `check` plans the live query, not the snapshot's, and also fails when the `TO` target lacks one of its output columns: an insert loses the value, and a refresh fails.

Some views are listed as not checked:

| Reason | Meaning | Fails the check |
|--------|---------|-----------------|
| `parameterized` | The view needs parameters | No |
| `access_denied` | The user may not read the view, its definition or something it reads, or may not call its table function | No |
| `not_created` | The view is missing on the server and migrations are pending | No |
| `not_confirmed` | The user cannot change settings or uses the old analyzer, and the error may come from a subquery that was not run. Any subquery in the view counts | No |
| `server_error` | Another error, such as a timeout or memory limit, that doesn't show the view is broken | Yes, as `views_not_checked` |

A lost connection fails the command.

Not detected: errors that depend on the rows, such as a view that still converts a column to a number after the column became a `String`, and output types that a target cannot store.

A working view can be reported as broken when a scalar subquery picks the table that `merge()` reads or an aggregate function by name.

#### After a deploy

Run `chkit check --only-views` as the last deploy step. It needs only the snapshot and a connection, and skips pending migrations, checksums, drift and plugins, so they cannot decide the result. It ignores `check.failOnBrokenViews`, counts a missing view as broken and cannot be combined with `--table`.

```
Check status: failed
Broken views: 1 (14 checked)
- analytics.daily_totals: Unknown expression identifier `amount` in scope SELECT sum(amount) AS total FROM analytics.events.
Views not checked: 1
- analytics.events_by_id: parameterized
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
    "notChecked": [{ "view": "analytics.events_by_id", "reason": "parameterized" }]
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

`views` is present only when the views were tried. `notChecked` entries other than `parameterized` have the ClickHouse `error`.

Possible values for `failedChecks`:
- `pending_migrations` — pending migrations exist
- `checksum_mismatch` — applied migration checksums don't match
- `schema_drift` — live schema differs from snapshot
- `broken_views` — a view no longer works
- `views_not_checked` — a server error left a view without a result
- `plugin:<name>` — a plugin check reported an error

## Related commands

- [`chkit status`](/cli/status/) — view migration state details
- [`chkit drift`](/cli/drift/) — inspect drift details
- [`chkit migrate`](/cli/migrate/) — apply pending migrations to resolve check failures
