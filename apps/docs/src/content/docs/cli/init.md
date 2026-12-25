---
title: "chkit init"
description: "Scaffold a chkit project — config, example schema and dependencies."
sidebar:
  order: 2
---

Creates a project config and a starter schema in the current directory.

## Synopsis

```
chkit init [flags]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--help`, `-h` | boolean | `false` | Print help without writing files or installing packages. |
| `--yes`, `-y` | boolean | `false` | Accepted for compatibility. Has no effect. |

See [global flags](/cli/overview/#global-flags).

## Behavior

### 1. Scaffold files

Writes two files relative to the current working directory, leaving any that already exist untouched:

1. **`clickhouse.config.ts`** — sets `schema: './src/db/schema/**/*.ts'`, [output paths](/configuration/overview/) and an empty `plugins` array.
2. **`src/db/schema/example.ts`** — a `MergeTree` table named `events` with `id` (`UInt64`), `source` (`String`) and `ingested_at` (`DateTime64(3)` with default `now64(3)`).

Under [chkit-py](/python/overview/), the same command writes `clickhouse.config.py` and `src/db/schema/example.py` instead.

### 2. Install dependencies

In TypeScript, if `@chkit/core` is missing, `init` creates a minimal `package.json` if needed and installs `chkit` and `@chkit/core` as dev dependencies. It uses the detected package manager (`npm`, `pnpm`, `yarn` or `bun`, default `bun`). If installation fails, run the printed install command.

### Connecting a database

`init` runs without prompting or connecting. The TypeScript starter requires `CLICKHOUSE_DB` before generation. Setting `CLICKHOUSE_URL` enables the connection and requires `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD` (an empty password is allowed). Include `CLICKHOUSE_CLUSTER` for cluster DDL.

The Python starter connects to `http://localhost:8123` as `default` with an empty password by default. Its table names the `default` database explicitly. If using another database, edit the table as well as `CLICKHOUSE_DB`. For an ObsessionDB service, see [Getting Started with ObsessionDB](/obsessiondb/getting-started/).

## Examples

**Scaffold a project:**

```sh
chkit init
# Set CLICKHOUSE_DB to the namespace you intend to manage before generate.
```

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | Unknown flag or unexpected argument |

## Related commands

- [Getting Started: add to an existing project](/getting-started/add-to-existing-project/) — the guided first-run flow
- [Getting Started with ObsessionDB](/obsessiondb/getting-started/) — connect the project to an ObsessionDB service
- [`chkit generate`](/cli/generate/) — generate migrations from your schema after init
