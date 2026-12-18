---
title: "chkit init"
description: "Scaffold a chkit project — config, example schema and dependencies."
sidebar:
  order: 2
---

Scaffolds a chkit project in the current directory: writes a `clickhouse.config.ts` and an example schema file, and installs dependencies if the project has none.

## Synopsis

```
chkit init [flags]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--help`, `-h` | boolean | `false` | Print help without writing files or installing packages. |
| `--yes`, `-y` | boolean | `false` | No effect: `init` never prompts. Accepted so existing scripts keep working. |

See [global flags](/cli/overview/#global-flags).

An unknown flag, long or short (`--bogus`, `-x`), or any argument that is not a flag (`chkit init foo`) stops `init` with exit code 1 before it writes anything.

## Behavior

`chkit init` runs two steps in order. Each is idempotent, so re-running on an existing project is safe.

### 1. Scaffold files

Writes two files relative to the current working directory, leaving any that already exist untouched:

1. **`clickhouse.config.ts`** — project config with sensible defaults: `schema: './src/db/schema/**/*.ts'`, `outDir: './chkit'`, `migrationsDir: './chkit/migrations'`, `metaDir: './chkit/meta'`, an empty `plugins` array, and a `clickhouse` block enabled when `CLICKHOUSE_URL` is supplied. A direct connection requires explicit `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` (intentionally empty is allowed), and `CLICKHOUSE_DB`; optional `CLICKHOUSE_CLUSTER` preserves cluster DDL metadata. Supplied target metadata remains available during offline generation.
2. **`src/db/schema/example.ts`** — a starter `MergeTree` table named `events` with columns `id` (`UInt64`), `source` (`String`), and `ingested_at` (`DateTime64(3)`, default expression `now64(3)`). The schema requires `CLICKHOUSE_DB` before generation; it does not invent a database namespace.

Under [chkit-py](/python/overview/), the same command writes `clickhouse.config.py` and `src/db/schema/example.py` instead.

### 2. Install dependencies

If `@chkit/core` does not already resolve from the project, `init` makes the project runnable: it writes a minimal `package.json` when none exists, then installs `chkit` and `@chkit/core` as dev dependencies using the detected package manager (`npm`, `pnpm`, `yarn`, or `bun`; defaults to `bun`). This is why `init` works in a brand-new empty folder, not just an existing project. A failed install never aborts `init` — it prints the manual install command and continues.

### Connecting a database

`init` connects to nothing and asks nothing. It ends by printing the next steps: set `CLICKHOUSE_DB`, edit the schema and generate, then set `CLICKHOUSE_URL`, `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD` before the first connected command. For an ObsessionDB service, see [Getting Started with ObsessionDB](/obsessiondb/getting-started/).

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
| non-zero | An unknown flag or an unexpected argument |

## Related commands

- [Getting Started: add to an existing project](/getting-started/add-to-existing-project/) — the guided first-run flow
- [Getting Started with ObsessionDB](/obsessiondb/getting-started/) — connect the project to an ObsessionDB service
- [`chkit generate`](/cli/generate/) — generate migrations from your schema after init
