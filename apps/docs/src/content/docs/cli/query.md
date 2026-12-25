---
title: "chkit query"
description: "Run a SQL query against the configured ClickHouse target."
sidebar:
  order: 10
---

Executes an ad-hoc SQL query against the configured target and prints the result.

## Synopsis

```
chkit query "<sql>" [flags]
```

The SQL must be a single positional argument. Wrap it in quotes if it contains spaces.

For SQL beginning with `-`, put `--` before the argument to avoid flag parsing, for example `chkit query -- "<sql>"`.

## Flags

No command-specific flags. See [global flags](/cli/overview/#global-flags).

## Behavior

`chkit query` runs the SQL through the `clickhouse` connection from your config. Without a `clickhouse` block it exits with `clickhouse config is required for query`.

Long queries request progress headers every 30 seconds to keep proxy connections open. With `readonly = 1`, progress headers depend on the server defaults.

### Statements

Statements without a result set print `(no rows)`. With `--json` they return empty `data` and `meta` arrays and `rows: 0`. Use `INSERT ... SELECT` for inserts. Inline `INSERT ... VALUES` is unsupported.

### Exact values

For [large integers and Decimals](#large-integers-and-decimals-are-strings), use Node.js 22+ or Bun with the TypeScript CLI. Table output shows unquoted strings and compact JSON for arrays, maps and tuples.

```
u64max               │ d128                           │ arr_u64
─────────────────────┼────────────────────────────────┼─────────────────────────────
18446744073709551615 │ 12345678901234567890.123456789 │ ["18446744073709551615","1"]

(1 row)
```

## Examples

```sh
chkit query "SELECT count() FROM users"
```

```
count()
───────
42

(1 row)
```

Run a single query against another server by changing its environment:

```sh
CLICKHOUSE_URL=https://staging.example.com chkit query "SELECT count() FROM users"
```

Machine-readable JSON output:

```sh
chkit query "SELECT count() FROM users" --json
```

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Query executed successfully |
| 1 | Missing SQL, no `clickhouse` config, or query failed |

## JSON output

`--json` returns the ClickHouse `JSON` format directly, without `command` or `schemaVersion`.

```json
{
  "data": [
    { "count()": "42" }
  ],
  "meta": [
    { "name": "count()", "type": "UInt64" }
  ],
  "rows": 1,
  "statistics": {
    "elapsed": 0.000773,
    "rows_read": 1,
    "bytes_read": 1
  },
  "query_id": "6f1c0e8e-5d5a-4f0e-9c1b-2b8d7c3e9a41"
}
```

- `data` — the result rows.
- `meta` — column names and ClickHouse types.
- `rows` — the number of result rows.
- `statistics` — server-side timing and read counters.
- `query_id` — present when the executor reports it.

### Large integers and Decimals are strings

Use `meta[].type` to interpret numeric results in both CLIs.

| ClickHouse type | JSON value |
|-----------------|------------|
| `UInt8`–`UInt32`, `Int8`–`Int32`, `Float32`, `Float64` | number |
| `UInt64`, `Int64`, `UInt128`, `Int128`, `UInt256`, `Int256` | string, e.g. `"18446744073709551615"` |
| `Decimal(P, S)` of any width | string, e.g. `"12345678901234567890.123456789"` |
| `JSON`, `Object`, `Dynamic` | number, or string when a 64-bit float cannot hold it |

In `data`, `totals` and `extremes`, all numbers in a column containing a wide integer or Decimal become strings, including nested values. For example, `Tuple(UInt8, UInt64)` returns both values as strings. For `JSON`, `Object` and `Dynamic`, only numbers that would lose precision become strings.

## Related commands

- [`chkit status`](/cli/status/) — show migration state
- [`chkit drift`](/cli/drift/) — compare snapshot to live ClickHouse
