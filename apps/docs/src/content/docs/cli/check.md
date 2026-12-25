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
| `--strict` | boolean | `false` | Fail on pending migrations, checksum mismatches and drift regardless of config |
| `-t`, `--table <selector>` | string | — | [Scope drift and plugin checks](/cli/overview/#table-scope). An empty match skips the check. |

Global flags documented on [CLI Overview](/cli/overview/#global-flags).

## Behavior

### Built-in policies

| Policy | Config key | Default | What it checks |
|--------|-----------|---------|----------------|
| Fail on pending | `check.failOnPending` | `true` | Pending migrations exist |
| Fail on checksum mismatch | `check.failOnChecksumMismatch` | `true` | Applied migration files have been modified |
| Fail on drift | `check.failOnDrift` | `true` | Live ClickHouse schema differs from snapshot ([not every property is compared](/cli/drift/#what-drift-does-not-compare)) |
| Fail on extra objects | `check.failOnExtraObjects` | `false` | Objects exist in ClickHouse that are not in your schema |

[Drift](/cli/drift/) reports `extra_object` even on shared databases. Set `check.failOnExtraObjects: true` to count unmanaged objects as drift when chkit owns the whole database. `--strict` leaves this option unchanged.

### Drift evaluation

`check` requires a ClickHouse connection. Without a snapshot, it skips drift even with `--strict`. Check `driftEvaluated` in JSON output. A [MergeTree index granularity](/configuration/overview/#mergetree-index-granularity-clickhouseindexgranularity) mismatch stops the command before policy checks.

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
    "failOnDrift": true
  },
  "ok": false,
  "failedChecks": ["pending_migrations", "plugin:codegen"],
  "pendingCount": 2,
  "checksumMismatchCount": 0,
  "drifted": false,
  "driftEvaluated": true,
  "driftReasonCounts": {},
  "driftReasonTotals": { "total": 0, "object": 0, "table": 0 },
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

Possible values for `failedChecks`:
- `pending_migrations` — pending migrations exist
- `checksum_mismatch` — applied migration checksums don't match
- `schema_drift` — live schema differs from snapshot
- `plugin:<name>` — a plugin check reported an error

## Related commands

- [`chkit status`](/cli/status/) — view migration state details
- [`chkit drift`](/cli/drift/) — inspect drift details
- [`chkit migrate`](/cli/migrate/) — apply pending migrations to resolve check failures
