---
title: Python Overview (beta)
description: Define ClickHouse schemas and run migrations with the beta Python implementation, chkit-py.
sidebar:
  order: 1
  badge:
    text: Beta
    variant: caution
---

Use `chkit-py` to define ClickHouse schemas and run the chkit migration workflow in Python. Python support is in beta; its API and CLI behavior may change between releases.

## Install

```sh
pip install chkit-py
chkit --help
```

The package is named `chkit-py` on PyPI; the import name is `chkit`.

## Quickstart

```sh
pip install chkit-py
chkit init                    # scaffold clickhouse.config.py + example schema
chkit generate --name init    # diff schema vs snapshot, write migrations/*.sql
chkit migrate --json          # inspect the pending plan without applying
chkit migrate --apply         # apply pending migrations
chkit status                  # show applied / pending counts
chkit check --strict          # CI gate (pending, drift, checksum)
```

Use the [CLI Reference](/cli/overview/) for shared commands, flags, exit codes, and `--json` output. `chkit --help` and `chkit <command> --help` print the same help as the TypeScript CLI, listing chkit-py's own commands and flags. chkit-py declares the ObsessionDB plugin flags on its commands, so `--help-plugins` lists them without loading the config. See the [TypeScript-only features](#differences-from-the-typescript-version) below. Config lives in `clickhouse.config.py` instead of `clickhouse.config.ts`, and schema files are Python modules instead of TypeScript modules.

## Design

- **Type checking.** Public APIs have type annotations checked with `mypy --strict` and pyright strict mode.
- **Pydantic v2 models.** Schema objects are frozen. Pydantic validates them at construction and rejects unknown fields.
- **Imperative core.** Pure functions over data; minimal classes outside of Pydantic models and the CLI shell.

## Interoperability with TypeScript chkit

Both implementations share snapshot and journal formats. Check the [TypeScript-only features](#differences-from-the-typescript-version) before switching planners.

- **Snapshots**: models serialize with the same camelCase JSON field names as `@chkit/core`, so `chkit/meta/snapshot.json` is readable by either implementation.
- **Journal**: migrations are recorded in the same ClickHouse `_chkit_migrations` table with the same schema and checksums.
- **SQL** — Both planners add `ON CLUSTER` when `clickhouse.cluster` is set. Generated DDL can differ for TypeScript-only features.

## Differences from the TypeScript version

The schema/migration CLI and backfill engine share the TypeScript workflow. The following features are TypeScript-only. chkit-py reports a TypeScript-only command such as `chkit add` as `Unknown command` and exits 1.

- [Extending a sorting key in place](/cli/generate/#extend-a-sorting-key). For the same change, chkit-py plans `DROP TABLE` and `CREATE TABLE`, which loses existing rows if applied.
- [Manual schema change warnings in `chkit migrate`](/cli/migrate/#manual-schema-changes).
- `chkit skills` proxy and the `create-chkit` scaffolder: use `chkit init` instead.
- [chkit Sync (beta)](/sync/), including the Sync plugin and the `chkit sync`, `chkit add`, and `chkit registry` commands.
- `deps.ts`-style dependency auto-install: install packages explicitly with `pip`.
- The project `entry` module: use `schema` globs to select Python schema files.

## These pages

Use the [Core API](/python/core-api/) to load and validate definitions, plan diffs, manage snapshots, and render SQL from Python. Use the Python tabs in the [Schema DSL Reference](/schema/dsl-reference/) for schema definitions.

## Related

- [Schema DSL Reference](/schema/dsl-reference/): `table()`, `view()`, `materialized_view()`, `dictionary()` with TypeScript/Python tabs.
- [CLI Reference](/cli/overview/): commands and flags, shared by both implementations.
- [Configuration Overview](/configuration/overview/): config keys with tabbed examples, identical modulo file extension.
