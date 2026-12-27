---
title: "chkit pull"
description: "Introspect live ClickHouse and generate a schema file."
sidebar:
  order: 8
---

Import a live ClickHouse schema into TypeScript or Python. `chkit pull` is a shortcut for `chkit plugin pull schema`.

## Synopsis

```
chkit pull [flags]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `-o`, `--out-file <path>` | string | [Plugin default](/plugins/pull/#options) or `src/db/schema/pulled.py` in Python | Output file |
| `-d`, `--database <db>` | string | — | Limit pull to specific databases (repeat or comma-separate) |
| `--dryrun` | boolean | `false` | Preview the generated schema without writing it |
| `-f`, `--force`, `--overwrite` | boolean | `false` | Allow overwriting an existing output file |

Global flags documented on [CLI Overview](/cli/overview/#global-flags).

## Behavior

In TypeScript, [install the pull plugin](/plugins/pull/#plugin-setup). Setting `enabled: false` disables both command forms (exit 1).

In TypeScript, selecting an existing empty database with `--database` or the plugin's `databases` option emits a [database declaration](/schema/dsl-reference/#databases) with the target default engine. Populated databases keep string names on the pulled objects.

In chkit-py, `pull` is built in. `chkit pull schema` and `chkit plugin pull schema` are aliases.

With `--json`, check `skippedObjects` and `warnings` before adopting the schema. In TypeScript, the warnings name live [clauses without a schema field](/cli/drift/#live-clauses-without-a-schema-field), which the pulled schema leaves out. The pull result uses `command: "schema"`. A dry run also includes the generated file in `content`.

## Examples

```sh
chkit pull --out-file ./src/db/schema/pulled.ts
```

```sh
chkit pull --database analytics --dryrun
```

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | Runtime error |
| 2 | Invalid pull configuration or an existing file without `--force` or `overwrite: true` |

## Related

- [Pull plugin reference](/plugins/pull/) — full documentation for configuration and output format
- [`chkit plugin`](/cli/plugin/) — list and run plugin commands directly
