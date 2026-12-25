---
title: "chkit codegen"
description: "Generate typed row models (TypeScript types or Pydantic models), plus TypeScript-only insert helpers and runtime migration modules from schema definitions."
sidebar:
  order: 9
---

Generate TypeScript row types or Python Pydantic models with this shortcut for `chkit plugin codegen codegen`. TypeScript can also generate Zod schemas, typed insert helpers and runtime migration modules.

## Synopsis

```
chkit codegen [flags]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--check` | boolean | `false` | Validate generated artifacts are up-to-date without writing |
| `--out-file <path>` | string | — | Override output file path |
| `--emit-zod` | boolean | — | Enable Zod validator generation |
| `--no-emit-zod` | boolean | — | Disable Zod validator generation |
| `--emit-ingest` | boolean | — | Enable typed insert helper generation |
| `--no-emit-ingest` | boolean | — | Disable typed insert helper generation |
| `--ingest-out-file <path>` | string | — | Override the generated insert helper file path |
| `--emit-migrations` | boolean | — | Enable runtime migration module generation |
| `--no-emit-migrations` | boolean | — | Disable runtime migration module generation |
| `--migrations-out-file <path>` | string | — | Override migrations output file path |
| `--bigint-mode <mode>` | string | — | Large integer mapping. See [options by language](/plugins/codegen/#options). |
| `--include-views` | boolean | `false` | Include views in generated output |

Python supports `--check`, `--out-file`, `--bigint-mode`, `--include-views` and `--table-name-style <pascal|camel|raw>`. See [global flags](/cli/overview/#global-flags).

## Behavior

Register the [codegen plugin](/plugins/codegen/#plugin-setup) in `plugins`. Without it the command exits 1 (`plugin_not_configured` in JSON). See [generated insert helpers](/plugins/codegen/#generated-insert-helpers) for compression and validation options.

### Check mode

With `--check`, the command validates that generated artifacts are current without writing files. This is useful in CI to detect stale types. Failure codes include:

- `codegen_missing_output` — types file missing
- `codegen_stale_output` — types content has drifted
- `codegen_missing_ingest_output` — generated insert helper file missing (when `emitIngest` is enabled)
- `codegen_stale_ingest_output` — generated insert helper content has drifted
- `codegen_missing_migrations_output` — migrations file missing (when `emitMigrations` is enabled)
- `codegen_stale_migrations_output` — migrations content has drifted

## Examples

```sh
chkit codegen
```

```sh
chkit codegen --check
```

```sh
chkit codegen --emit-zod --include-views
```

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | Error (including stale check) |
| 2 | Invalid plugin options |

## Related

- [Codegen plugin reference](/plugins/codegen/) — full documentation for configuration, options, and CI integration
- [`chkit generate`](/cli/generate/) — automatically runs codegen when `runOnGenerate` is enabled
- [`chkit plugin`](/cli/plugin/) — list and run plugin commands directly
