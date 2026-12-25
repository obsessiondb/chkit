---
title: "chkit add"
description: "Install an editable provider template and its dependencies for chkit Sync (beta)."
sidebar:
  order: 12
---

Installs an editable provider template into a TypeScript project, including its schema, ingestion readers, environment examples, and required packages.

This command belongs to [chkit Sync (beta)](/sync/). It is TypeScript only: chkit-py has no `chkit add` (see [Differences from the TypeScript version](/python/overview/#differences-from-the-typescript-version)). Schema management does not require provider templates.

## Synopsis

```sh
chkit add <name[@version] | URL | local.json> [flags]
```

## Flags

| Flag | Type | Default | Description |
|---|---|---|---|
| `--path <directory>` | string | Template's declared root | Relocate the provider directory inside the current project |
| `--dry-run` | boolean | `false` | Plan changes without writing files or installing packages |
| `--yes`, `-y` | boolean | `false` | Use defaults; accepted for scripted installs without overriding conflicts |
| `--with-tests` | boolean | `false` | Include the template's portable tests and fixtures |
| `--no-install` | boolean | `false` | Write source and dependency declarations without running the package manager |
| `--package-manager <name>` | string | Detected | Use `bun`, `npm`, `pnpm`, or `yarn` |
| `--registry <location>` | string | `github:obsessiondb/chkit` | Official GitHub registry, catalog URL, local directory, or local catalog file used to resolve template names |
| `--config <path>` | string | `clickhouse.config.ts` | Config file to create or update inside the project |
| `--json` | boolean | `false` | Emit the installation result as JSON |

See [CLI Overview](/cli/overview/#global-flags) for global flags.

## Behavior

### Resolution and compatibility

Use a name for the current template or `name@version` to pin an immutable release. Pass a built item URL or local JSON path to install directly. Build source manifests first with [`chkit registry build`](/cli/registry/).

Check the required CLI and package versions before installing. Incompatible dependencies block installation. Verify the destination's ClickHouse version separately.

### Project changes

The install plan can include:

- Provider files under the declared root or `--path`.
- A new config, or edits that register `sync()` and include the provider entry in an existing config.
- Explicit provider re-exports when the project already has an `entry` module.
- Required packages in `package.json` and missing example values in `.env.example`.
- Provenance, version, and installed file hashes in `.chkit/registry-lock.json`.

Review `--dry-run` for changes to an existing config. Computed configs, ambiguous exports and unsupported paths can require manual integration.

### Optional fixture tests

`--with-tests` includes files marked `role: "test"` in the template manifest, alongside the normal source. Attio ships tests with mocked HTTP responses and an in-memory destination; they run with Bun and require no provider credentials or ClickHouse server:

```sh
chkit add attio --with-tests
bun test src/integrations/attio/tests/attio.test.ts
```

To add tests later, repeat the same version and path with `--with-tests`. Adjust the test path for `--path`. Use `chkit registry inspect` to check test files and development dependencies.

### Package installation

Package-manager selection uses `--package-manager`, then the project's `packageManager` field, then a single recognized lockfile, then CLI environment detection. Multiple package-manager lockfiles require an explicit choice.

Use `--no-install` to defer package installation. After a deferred or failed install, rerun the same command without `--no-install`. Files and dependency declarations stay in place.

### File ownership and conflicts

The copied source belongs to your project. Reinstalling at the same version and path leaves identical files alone and reports modified or deleted files as conflicts.

Review changes of version, origin or root in a separate checkout. `--yes` does not override conflicts.

Installations made through the previous docs-site default keep that origin in their lock file. For those projects, repeat `add` with the original reference and `--registry https://chkit.obsessiondb.com/r/registry.json`, for example:

```sh
chkit add attio --registry https://chkit.obsessiondb.com/r/registry.json
```

If the original reference was pinned, keep that version pin. A bare name remains repeatable while the docs-site catalog serves the installed version.

`--path` must be a normalized relative directory inside the project. Absolute targets, path traversal, and symlink destinations are rejected.

### Database and provider access

Installation does not run migrations, query the provider API, start ingestion, or schedule future runs. Configure credentials, inspect `chkit sync list`, and follow the [template first-run workflow](/api-sync/templates/#first-run).

## Examples

**Install Attio with its fixture tests:**

```sh
chkit add attio --with-tests
```

**Inspect a pinned installation plan:**

```sh
chkit add attio@0.1.2 --dry-run --json
```

**Choose the provider directory:**

```sh
chkit add attio --path src/providers/attio
```

**Write files for a later dependency install:**

```sh
chkit add attio --yes --no-install --package-manager pnpm
```

**Install a locally built item:**

```sh
chkit add ./registry-output/attio/0.1.2.json --yes
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Successful plan or installation |
| 1 | Resolution, validation, conflict, write, or package-install error |

## JSON output

Results include `command: "add"`, `schemaVersion: 1`, `ok`, and `dryRun`. The plan reports `template` (`name`, `version`, `origin`), `files`, missing `dependencies`, selected `packageManager`, `noInstall`, `withTests`, `alreadyInstalled`, and `installRequired`. The last field describes whether dependency installation was required when the plan was created.

Each planned file has a project-relative `path`, an `action` of `create` or `update`, and its complete planned `content`. Dry-run output therefore includes local configuration source that the installer plans to change.

**Unchanged repeated installation:**

```json
{
  "command": "add",
  "schemaVersion": 1,
  "ok": true,
  "dryRun": false,
  "template": {
    "name": "attio",
    "version": "0.1.2",
    "origin": "https://raw.githubusercontent.com/obsessiondb/chkit/main/registry/attio/releases/0.1.2.json"
  },
  "files": [],
  "dependencies": [],
  "packageManager": "bun",
  "noInstall": false,
  "withTests": false,
  "alreadyInstalled": true,
  "installRequired": false
}
```

Check `dryRun` to distinguish a plan from an applied install. Both include the contents of planned files.

**Error:**

```json
{
  "command": "add",
  "schemaVersion": 1,
  "ok": false,
  "error": {
    "code": "error",
    "message": "Local template file was modified: src/integrations/attio/config.ts. It will not be restored or overwritten."
  }
}
```

## Related commands

- [Apps & integrations](/integrations/): browse apps and their complete sync guides.
- [`chkit registry`](/cli/registry/): discover, inspect, and build templates.
- [`chkit sync`](/cli/sync/): inspect and run the installed pipeline.
- [`chkit generate`](/cli/generate/): generate destination migrations.
- [`chkit migrate`](/cli/migrate/): review and apply the destination schema.
