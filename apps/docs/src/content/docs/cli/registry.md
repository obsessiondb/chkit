---
title: "chkit registry"
description: "Browse, inspect, and build versioned provider templates for chkit Sync (beta)."
sidebar:
  order: 13
---

Discovers provider templates and builds source catalogs into static, installable JSON artifacts.

This command belongs to [chkit Sync (beta)](/sync/). It is TypeScript only: chkit-py has no `chkit registry` (see [Differences from the TypeScript version](/python/overview/#differences-from-the-typescript-version)). See the [Sync CLI overview](/sync/cli/) for the relationship between registry browsing, installation, and stream execution.

## Synopsis

```sh
chkit registry list [flags]
chkit registry inspect <name[@version] | URL | local.json> [flags]
chkit registry build [manifest] [flags]
```

## Flags

| Flag | Type | Default | Description |
|---|---|---|---|
| `--registry <location>` | string | `github:obsessiondb/chkit` | Official GitHub registry, catalog URL, local directory, or local catalog file for `list` and name-based `inspect` |
| `--output <directory>` | string | `public/r` | Artifact output directory for `build` |
| `--json` | boolean | `false` | Emit machine-readable results |

The optional build manifest defaults to `registry/registry.json`. These operations do not require a project config or ClickHouse connection. See [CLI Overview](/cli/overview/#global-flags) for global flags.

## Behavior

### List

Browse current templates on the [official registry](/integrations/) or pass `--registry` for a custom catalog. A local directory resolves to `registry.json`. A URL without a `.json` path selects a registry directory.

### Inspect

Use `name` for the current release, `name@version` for a pinned release, or a URL or local path for a specific built item.

Check copied files, optional tests, dependencies, `.env.example` defaults, credential setup, scopes, resource coverage and compatibility before installing. A pinned release shows its bundled changelog when available.

### Build

Builds the following files from a [source catalog](/api-sync/registry-authoring/#declare-the-catalog) and its manifest-relative paths.

- `registry.json`, the current catalog without embedded source content.
- `<name>.json`, the latest built item.
- `<name>/<version>.json`, an immutable built item.

Use a new version for changed content. Keep previous versions in the output directory so the build can detect attempts to overwrite them.

See [Publish a registry](/api-sync/registry-authoring/) for the source manifest and release workflow.

## Examples

**List official templates:**

```sh
chkit registry list
```

**Inspect a pinned version:**

```sh
chkit registry inspect attio@0.1.2
```

**Build a custom registry:**

```sh
chkit registry build registry/registry.json --output ./registry-output
```

**List a local build as JSON:**

```sh
chkit registry list --registry ./registry-output --json
```

**Inspect an item by URL:**

```sh
chkit registry inspect https://example.com/r/attio/0.1.2.json
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Fetch, parse, validation, source-file, or immutable-version error |

## JSON output

**List:** filter the full resource metadata to show app identity and coverage:

```sh
chkit registry list --json | jq '{command, schemaVersion, ok, action, items: [.items[] | {name, title, version, resourceCount, documentation}]}'
```

```json
{
  "command": "registry",
  "schemaVersion": 1,
  "ok": true,
  "action": "list",
  "items": [
    {
      "name": "attio",
      "title": "Attio",
      "version": "0.1.2",
      "resourceCount": 9,
      "documentation": "https://chkit.obsessiondb.com/integrations/attio/"
    }
  ]
}
```

The `resources` array preserves the manifest's resource descriptions, scopes, strategies, and optional titles, destination tables, and API endpoints. `inspect --json` includes provider authentication, derived views, sync behavior, and versioned `changelog` entries under `item.meta.chkit` when declared. `documentation`, `logo`, and `changelog` are omitted for older or custom items without those optional fields.

**Inspect:** returns `action: "inspect"`, the resolved `origin`, and the full built `item`, including source contents and `meta.chkit`. To extract only the item identity:

```sh
chkit registry inspect attio --json | jq '{command, schemaVersion, ok, action, origin, name: .item.name, version: .item.meta.chkit.version}'
```

```json
{
  "command": "registry",
  "schemaVersion": 1,
  "ok": true,
  "action": "inspect",
  "origin": "https://raw.githubusercontent.com/obsessiondb/chkit/main/registry/attio/releases/0.1.2.json",
  "name": "attio",
  "version": "0.1.2"
}
```

**Build:** file paths are absolute and reflect the selected output directory.

```json
{
  "command": "registry",
  "schemaVersion": 1,
  "ok": true,
  "action": "build",
  "items": ["attio@0.1.2"],
  "files": [
    "/project/registry-output/attio/0.1.2.json",
    "/project/registry-output/attio.json",
    "/project/registry-output/registry.json"
  ]
}
```

**Error:**

```json
{
  "command": "registry",
  "schemaVersion": 1,
  "ok": false,
  "error": {
    "code": "error",
    "message": "Invalid template reference: invalid/name"
  }
}
```

## Related commands

- [Apps & integrations](/integrations/): browse logos, integration guides, and sync coverage.
- [`chkit add`](/cli/add/): install a built template into a project.
- [Provider templates](/api-sync/templates/): source ownership and customization.
- [Publish a registry](/api-sync/registry-authoring/): format and release guidance.
