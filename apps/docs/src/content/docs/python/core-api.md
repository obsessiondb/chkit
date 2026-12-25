---
title: Python Core API (beta)
description: The beta Python implementation's chkit.core pipeline for loading, validation, diffing, planning, snapshots, and SQL rendering.
sidebar:
  order: 3
  badge:
    text: Beta
    variant: caution
---

`chkit.core` exposes the pipeline underneath the beta Python CLI as plain functions over Pydantic models — load definitions, validate them, diff against a snapshot, and render SQL, all without the CLI.

```python
from chkit import (
    load_schema_definitions,
    validate_definitions,
    plan_diff,
    to_create_sql,
    apply_on_cluster_to_plan,
    define_config,
    resolve_config,
)
from chkit.core import create_snapshot, canonicalize_definitions, assert_valid_definitions
```

## The pipeline

`chkit generate` is, in essence, this sequence:

```python
from chkit import load_schema_definitions, plan_diff

old = snapshot.definitions          # previous snapshot (use [] on first run)
new = load_schema_definitions("./src/db/schema/**/*.py")
plan = plan_diff(old, new)

for op in plan.operations:
    print(op.risk, op.type, op.sql)
```

Each stage is available on its own.

## Loading definitions

### `load_schema_definitions(schema_globs, *, cwd=None)`

Resolves one glob (or a list of globs), imports each matching Python module, collects every module-level schema definition, and returns them canonicalized. Raises `SchemaLoaderError` when no files match (`NO_MATCH_MESSAGE`) and `ModuleLoadError` when a schema module fails to import.

```python
definitions = load_schema_definitions("./src/db/schema/**/*.py")
```

### `collect_definitions_from_module(mod)`

The lower-level collector: takes a module's `__dict__`-style mapping, walks its values (including nested lists and tuples), and returns the schema definitions found, deduplicated and canonicalized.

## Canonicalization

### `canonicalize_definitions(definitions, *, index_granularity=None)`

Returns normalized definitions, deduplicated by identity and sorted by kind, database and name. For MergeTree tables without `index_granularity`, supply the [server default](/configuration/overview/#mergetree-index-granularity-clickhouseindexgranularity). `None` uses 8192.

### `definition_key(definition)`

Returns the stable identity string `"<kind>:<database>.<name>"` used for deduplication and operation keys.

## Validation

### `validate_definitions(definitions)`

Returns a list of `ValidationIssue` objects — empty when the definitions are valid. Each issue has a `code` (e.g. `duplicate_column_name`, `order_by_missing_column`, `codec_chain_must_end_with_general`), the offending object's `kind`, `database`, and `name`, and a human-readable `message`.

### `assert_valid_definitions(definitions)`

Raises `ChxValidationError` on validation failure. Read the issue list from `.issues`.

### `collect_definition_warnings(definitions)`

Returns the `ValidationIssue` objects that `generate` and `check` print as warnings but never fail on, such as `quoted_string_default` for a plain string default written as a quoted SQL literal (`"'standard'"`).

## Planning

### `plan_diff(old_definitions, new_definitions, *, index_granularity=None)`

Canonicalizes both sides (with `index_granularity`, as `canonicalize_definitions`), validates the new side, and returns a `MigrationPlan`:

- `operations` — ordered `MigrationOperation` list; each has a `type` (e.g. `create_table`, `alter_table_add_column`, `drop_table`), a `key` identifying the object, a `risk` level, and the rendered `sql`.
- `risk_summary` — counts of `safe` / `caution` / `danger` operations.
- `rename_suggestions` — detected drop+add column pairs that look like renames, each with the `confirmation_sql` to apply the rename instead.

See [destructive operation safety](/cli/migrate/#destructive-operation-safety) for approval requirements.

```python
plan = plan_diff(old, new)
if plan.risk_summary.danger > 0:
    raise SystemExit("plan contains destructive operations")
```

## Snapshots

### `create_snapshot(definitions, *, index_granularity=None)`

Canonicalizes the definitions (with `index_granularity`, as `canonicalize_definitions`) and returns a `SnapshotV1` — `version: 1`, a UTC `generated_at` timestamp, and the canonical definition list. Serialized with camelCase aliases it has the same JSON shape as the TypeScript `chkit/meta/snapshot.json`:

```python
snapshot = create_snapshot(definitions)
payload = snapshot.model_dump(mode="json", by_alias=True)
```

Load a snapshot with `SnapshotV1.model_validate_json(text)`. Check [TypeScript compatibility](/python/overview/#interoperability-with-typescript-chkit) first.

## SQL rendering

### `to_create_sql(definition)`

Renders a single definition to its `CREATE TABLE` / `CREATE VIEW` / `CREATE MATERIALIZED VIEW` DDL string. Validates first, so it raises `ChxValidationError` on an invalid definition.

### `apply_on_cluster_to_plan(plan, cluster)`

Adds `ON CLUSTER '<name>'` to DDL and rename confirmation SQL. Pass `None` to leave the plan unchanged.

## Configuration

### `define_config(config)`

Anchors the config object in `clickhouse.config.py`. Accepts a `ChxUserConfig` instance, a plain dict (validated through Pydantic on entry), or a callable `(env: ChxConfigEnv) -> config` for dynamic per-command configs (see the [CI/CD guide](/guides/ci-cd/)):

```python
import os

from chkit import define_config

config = define_config(
    {
        "schema": "./src/db/schema/**/*.py",
        "outDir": "./chkit",
        "clickhouse": {
            "url": os.environ.get("CLICKHOUSE_URL", "http://localhost:8123"),
            "username": os.environ.get("CLICKHOUSE_USER", "default"),
            "password": os.environ.get("CLICKHOUSE_PASSWORD", ""),
            "database": os.environ.get("CLICKHOUSE_DB", "default"),
        },
    }
)
```

### `resolve_config(config)`

Returns a `ChxResolvedConfig` with [configuration defaults](/configuration/overview/#core-fields). Read the resolved directories as `out_dir`, `migrations_dir` and `meta_dir`. Use an identifier or `{macro}` for `clickhouse.cluster` to avoid a `ValueError`. Read the positive integer `clickhouse.indexGranularity` with `configured_index_granularity(config)`.

## Related

- [Schema DSL Reference](/schema/dsl-reference/) — building the definitions this pipeline consumes, with synced TypeScript/Python examples.
- [CLI: `chkit generate`](/cli/generate/) — the CLI wrapper around `plan_diff`.
- [CLI: `chkit migrate`](/cli/migrate/) — how plans are applied and journaled.
