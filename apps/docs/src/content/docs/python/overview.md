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
chkit init                    # scaffold clickhouse.config.py + example schema
chkit generate --name init    # diff schema vs snapshot, write migrations/*.sql
chkit migrate --json          # inspect the pending plan without applying
chkit migrate --apply         # apply pending migrations
chkit status                  # show applied / pending counts
chkit check --strict          # CI gate (pending, drift, checksum)
```

Use `clickhouse.config.py` and Python schema modules. See the [CLI Reference](/cli/overview/) for shared flags, exit codes and JSON output. `chkit --help` and `chkit <command> --help` list Python commands and options. `--help-plugins` includes ObsessionDB flags without loading the config.

## Design

The public API is typed. Schema objects are frozen Pydantic v2 models that reject unknown fields at construction.

## Interoperability with TypeScript chkit

Both CLIs use the same migration journal and camelCase snapshot format. For a shared snapshot, use string database names and omit TypeScript [database declarations](/schema/dsl-reference/#databases), [sampling keys](/schema/dsl-reference/#sampling-in-typescript), [column TTLs](/schema/dsl-reference/#ttl-string--sqlfragment-optional) and [initial table loads](/schema/dsl-reference/#initial-load-from-a-select). Python cannot load those definitions.

## Differences from the TypeScript version

The following features are TypeScript-only. Unsupported commands exit 1.

- [Extending a sorting key in place](/cli/generate/#extend-a-sorting-key). **chkit-py drops and recreates the table, losing existing rows if applied.**
- [Manual schema warnings](/cli/migrate/#manual-schema-changes) and [view replacement checks](/cli/migrate/#view-replacements).
- `chkit skills` proxy and the `create-chkit` scaffolder: use `chkit init` instead.
- [chkit Sync (beta)](/sync/), including the Sync plugin and the `chkit sync`, `chkit add`, and `chkit registry` commands.
- `deps.ts`-style dependency auto-install: install packages explicitly with `pip`.
- The project `entry` module: use `schema` globs to select Python schema files.

## These pages

Use the [Core API](/python/core-api/) to load and validate definitions, plan diffs, manage snapshots, and render SQL from Python. Use the Python tabs in the [Schema DSL Reference](/schema/dsl-reference/) for schema definitions.

## Related

- [Schema DSL Reference](/schema/dsl-reference/): `table()`, `view()`, `materialized_view()`, `dictionary()` with TypeScript/Python tabs.
- [CLI Reference](/cli/overview/): commands and flags, shared by both implementations.
- [Configuration Overview](/configuration/overview/) — config keys and examples.
