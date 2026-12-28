---
title: "chkit drift"
description: "Compare the snapshot against live ClickHouse and report schema differences."
sidebar:
  order: 6
---

Compares the local snapshot with the live ClickHouse schema.

## Synopsis

```
chkit drift [flags]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `-t`, `--table <selector>` | string | — | Scope drift detection to matching tables |

Global flags documented on [CLI Overview](/cli/overview/#global-flags).

## Behavior

Use the `snapshot.json` in `metaDir` and a connection whose [MergeTree index granularity](/configuration/overview/#mergetree-index-granularity-clickhouseindexgranularity) matches the server default.

### What drift compares

- **Databases (TypeScript)** — [Declared databases](/schema/dsl-reference/#databases), including empty ones, and any specified engine name. Engine arguments are excluded. For external catalogs, mirrors, overlays and backup mounts, declare an object in the database to include its contents in drift checks.
- **Objects** — Presence, kind and comment for tables, views, materialized views and dictionaries. [Check policies](/cli/check/#built-in-policies) determine whether extra objects count as drift.
- **Tables** — Columns by name, engine, keys, partition, TTL, skip indexes, projections, constraints and declared settings. See [Drift reason codes](#drift-reason-codes) for the full list.
- **Views and materialized views** — [Queries, `TO` targets](#view-and-materialized-view-queries) and, in TypeScript, `REFRESH` schedules.
- **Dictionaries** — [Structure, source, layout, lifetime and settings](#dictionary-definitions).

### Live clauses without a schema field

In TypeScript, `drift` lists column and projection clauses that the schema cannot declare, such as column `STATISTICS` and `SETTINGS`, usually added with a [manual migration](/cli/generate/#empty-mode). See `unmanagedClauses` in `--json`. They do not count as drift, and `check` only warns about them. [`migrate` warns](/cli/migrate/#clauses-lost-in-a-rebuild) before a migration drops them.

### What drift does not compare

Check these properties separately with `SHOW CREATE`, even when using `chkit check --strict`.

- Column order and undeclared table settings. chkit adds new columns at the end, so a live order that differs from the schema is normal.
- View queries that ClickHouse cannot format or that contain redacted secrets.
- [Dictionary secrets and skipped clauses](#dictionary-definitions).

### Engine normalization

A managed `Shared*` engine matches its unprefixed counterpart. On ObsessionDB and ClickHouse Cloud, a declared `Replicated*` engine can also appear as `Shared*` without the Keeper path and replica name. Column names and strings in engine arguments are case-sensitive.

### Nullable columns

A change in nullability reports `changed_column`. See [column types](/schema/dsl-reference/#columns) for declaration options.

### Column type aliases

The TypeScript CLI resolves type aliases against the connected server. ClickHouse ignores display widths and defaults `Decimal` to `Decimal(10, 0)` and `Decimal(P)` to `Decimal(P, 0)`.

Without read access to `system.data_type_families`, aliases can report `changed_column`. Look for `warning` in `drift --json` or `warnings` in `check --json`.

### Aggregate state versions

After a ClickHouse upgrade, an existing `AggregateFunction` column can keep its old format while the default changes. If `drift` reports `changed_column` even though the schema matches `SHOW CREATE TABLE`, specify the stored version before the function name, as in `AggregateFunction(0, uniq, UInt64)`.

### Nested columns

With the default `flatten_nested = 1`, reports list individual fields such as `n.x`. If all fields are missing, or the column was created with `flatten_nested = 0`, look for `n`.

### Expression normalization

If ClickHouse cannot format an expression, spelling differences can appear as drift. For `ttl_mismatch`, compare the rules and their order with `SHOW CREATE TABLE`. In chkit-py even equivalent lists of rules can differ. For snapshots from an older version, [review TTL whitespace after upgrading](/cli/generate/#review-ttl-whitespace-after-upgrading).

In TypeScript, invalid UTF-8 outside a single-quoted literal produces a warning and counts as drift. Inspect the named objects before changing the schema.

### View and materialized view queries

Qualify table and dictionary names in queries, especially if the drift connection uses a different default database from the one that created the view. A SQL UDF that ignores an argument can hide changes to that argument. Keep all inputs in local stand-ins.

For `query_mismatch` and `target_mismatch`, `expected` is the snapshot value and `actual` the live value. An empty `actual` for a target means the materialized view uses an inner table. Drift excludes these backing tables.

### Keys and partition

In TypeScript, if chkit cannot tell whether a key expression refers to a column or a constant, `drift` warns and continues comparing other fields. `check` fails by default. Before adopting the table, check the original `CREATE TABLE` statement for quoted column names in the affected key.

Before adopting a pulled partition expression, [check the migration plan](/cli/generate/#partition-literals-after-a-pull).

### Dictionary definitions

Drift skips dictionaries without a single top-level `SOURCE`. If ClickHouse cannot format the dictionary, only the source is eligible for comparison.

Source differences omit passwords, headers, connection strings, tokens, SSL credentials and recognized secrets in URLs. Verify credentials separately. ClickHouse can store sensitive values in plain text. Drift skips the entire source if it contains a function call or ClickHouse redacts another value.

For [dictionary mismatches](#drift-reason-codes), `expected` and `actual` show the snapshot and live clauses with source secrets masked.

### SQL comments

SQL comments are excluded from drift checks. See [SQL fragments](/schema/dsl-reference/#sql-fragments).

### Expression defaults

If ClickHouse rewrites an [expression default](/schema/dsl-reference/#default-string--number--boolean--sqlexpression-optional) and `drift` reports `changed_column`, use the expression from `SHOW CREATE TABLE`.

### Column codecs

Check the codec arguments in `SHOW CREATE TABLE`. ClickHouse can supply defaults such as the column width for `Delta`. For [raw codecs](/schema/dsl-reference/#codec-columncodecspec-optional) outside the typed API, use the stored spelling.

### Drift reason codes

**Object-level drift:**

| Code | Meaning |
|------|---------|
| `database_engine_mismatch` | A declared database has a different engine name (TypeScript) |
| `missing_object` | Expected object not found in ClickHouse |
| `extra_object` | Object in ClickHouse not in snapshot |
| `kind_mismatch` | Object exists but is a different kind (e.g. table vs view) |
| `query_mismatch` | A view or materialized view query differs from the snapshot |
| `target_mismatch` | A materialized view writes to a different `TO` table than the snapshot |
| `refresh_mismatch` | A materialized view's `REFRESH` schedule or its settings differ from the snapshot (TypeScript) |
| `comment_mismatch` | A table, view, materialized view or dictionary comment differs from the snapshot |
| `structure_mismatch` | A dictionary's attributes, primary key or `RANGE` differ from the snapshot |
| `source_mismatch` | A dictionary's `SOURCE` differs from the snapshot |
| `layout_mismatch` | A dictionary's `LAYOUT` differs from the snapshot |
| `lifetime_mismatch` | A dictionary's `LIFETIME` differs from the snapshot |
| `dictionary_setting_mismatch` | A dictionary's `SETTINGS` differ from the snapshot |

**Table-level drift:**

| Code | Meaning |
|------|---------|
| `missing_column` | Column in snapshot not found in live table |
| `extra_column` | Column in live table not in snapshot |
| `changed_column` | Column exists but type, default, column kind, comment, codec, or [TTL](/schema/dsl-reference/#ttl-string--sqlfragment-optional) differs |
| `setting_mismatch` | Table setting value differs |
| `index_mismatch` | Index definition differs |
| `ttl_mismatch` | TTL expression differs |
| `engine_mismatch` | Table engine differs after [engine normalization](#engine-normalization) |
| `primary_key_mismatch` | Primary key expression differs |
| `order_by_mismatch` | ORDER BY expression differs |
| `sample_by_mismatch` | Missing, changed or [undeclared sampling key](/cli/migrate/#manual-schema-changes) (TypeScript) |
| `partition_by_mismatch` | PARTITION BY expression differs |
| `unique_key_mismatch` | Unique key expression differs |
| `projection_mismatch` | Projection definition differs |
| `constraint_mismatch` | A `CHECK` or `ASSUME` constraint is missing, extra, or differs in kind or expression |

## Examples

**Check for drift:**

```sh
chkit drift
```

**Check drift for a specific table:**

```sh
chkit drift --table analytics.events
```

**JSON output for CI:**

```sh
chkit drift --json
```

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Comparison completed, including when drift is found, or no tables matched the selector |
| 1 | Error, such as a missing snapshot or connection failure |

Use [`chkit check`](/cli/check/) with `failOnDrift` to enforce drift-free state in CI.

## JSON output

```json
{
  "command": "drift",
  "schemaVersion": 1,
  "scope": { "enabled": false },
  "snapshotFile": "./chkit/meta/snapshot.json",
  "expectedCount": 5,
  "actualCount": 6,
  "drifted": true,
  "missing": ["table:analytics.sessions"],
  "extra": ["table:analytics.temp_import"],
  "kindMismatches": [],
  "objectDrift": [
    { "code": "missing_object", "object": "analytics.sessions", "expectedKind": "table", "actualKind": null },
    {
      "code": "query_mismatch",
      "object": "analytics.orders_mv",
      "expected": "SELECT day, amount FROM orders WHERE status != 'Refunded'",
      "actual": "SELECT day, amount FROM orders WHERE (status != 'Refunded') AND (amount > 0)"
    }
  ],
  "tableDrift": [
    {
      "table": "analytics.events",
      "reasonCodes": ["extra_column", "setting_mismatch"],
      "missingColumns": [],
      "extraColumns": ["debug_flag"],
      "changedColumns": [],
      "settingDiffs": [{ "name": "index_granularity", "expected": "8192", "actual": "4096" }],
      "indexDiffs": [],
      "ttlMismatch": false,
      "engineMismatch": false,
      "primaryKeyMismatch": false,
      "orderByMismatch": false,
      "uniqueKeyMismatch": false,
      "sampleByMismatch": false,
      "partitionByMismatch": false,
      "projectionDiffs": [],
      "constraintDiffs": []
    }
  ],
  "unmanagedClauses": [
    { "object": "analytics.events", "column": "payload", "clause": "SETTINGS", "sql": "SETTINGS (min_compress_block_size = 1024)" }
  ]
}
```

## Related commands

- [`chkit generate`](/cli/generate/) — create a snapshot (required before drift checks)
- [`chkit check`](/cli/check/) — enforce drift-free state as a CI gate
