---
title: Provider templates
description: Install editable provider schemas and readers for chkit Sync (beta) with one command.
---

Provider templates install editable TypeScript source for an API's ClickHouse schema, readers, and [chkit Sync (beta)](/sync/) pipeline.

Browse the [app registry and integration list](/integrations/) for available providers, logos, and a dedicated guide to each app's records and sync behavior.

## Install a provider

Run from an existing TypeScript project with `package.json`:

```sh
bunx chkit add attio
```

Official templates from version `0.4.0` use [native Effect readers](/api-sync/readers/#effect-readers) by default. They require `effect` at `^4.2.1`. The required versions of `chkit`, `@chkit/core` and `@chkit/plugin-sync` depend on the template version.

- Attio, Circleback, GitHub, Lemlist, Linear and Slack `0.4.1` require `^0.2.0-beta.24`.
- All eight templates at `0.4.0`, including Google Calendar and Google Meet, require `^0.2.0-beta.22`. Pin that version with a command such as `chkit add github@0.4.0` to keep the earlier package range.

`chkit add` checks the entire range declared in `package.json`. Even with compatible versions in the lockfile, a chkit range of `^0.2.0-beta.21` or an Effect range of `^4.0.0` or `3.x` can block installation. Review compatibility, update those declarations to the required ranges, reinstall dependencies and retry. The installer leaves existing declarations and installed copies alone.

For a fresh install with generator readers on chkit `0.2.0-beta.19` through `0.2.0-beta.21`, use `chkit add <name>@0.3.2` for any of the eight providers, including `chkit add linear@0.3.2`. Linear `0.3.3` already requires beta.22. Generator readers can still run without Effect.

Edit and commit the copied TypeScript files in your project. Check the [integration guides](/integrations/) for coverage and limitations.

## Include the integration tests

Use `--with-tests` to copy the provider's portable tests with its source:

```sh
bunx chkit add attio --with-tests
bun test src/integrations/attio/tests/attio.test.ts
```

Run the portable tests after changing pagination, validation or row identities. The Attio fixtures need no API credentials or database.

## Inspect before installing

```sh
bunx chkit registry list
bunx chkit registry inspect attio
bunx chkit add attio --dry-run
```

[`registry inspect`](/cli/registry/#inspect) shows provider requirements. `add --dry-run` shows the planned project changes.

Pin an item version for a reproducible installation:

```sh
bunx chkit add attio@0.1.2
```

Template versions are independent of chkit package versions. Their metadata declares the compatible CLI and Sync plugin ranges.

## First run

Installation prepares source files and project configuration. Set the provider credentials and the existing project's direct ClickHouse connection, then inspect the graph and generate migrations:

```sh
bunx chkit sync list
bunx chkit generate --name add-attio
bunx chkit migrate --json
```

Review the migration SQL before applying it. For the Attio template, run:

```sh
bunx chkit migrate --apply
bunx chkit sync run --tag provider:attio
```

`add` does not create tables, call the provider API, start ingestion, or configure a scheduler. See [Scheduling and recovery](/api-sync/operations/) when the first run succeeds.

## Existing schema and config

[`chkit add`](/cli/add/#project-changes) adds the provider's exports to the existing `entry` module or its path to `schema`. It creates a config if needed and registers `sync()` (or `ingest()` for legacy templates).

Review `--dry-run` before installation. Keep existing schema objects discoverable. Omitting an export can cause `generate` to plan a drop.

## Remove unneeded resources

Start by removing the stream from the copied provider's pipeline. Keep the associated schema exports to retain existing tables and views under migration management.

Removing a table or view export changes the desired database schema. Generate and review a migration before removing that schema from the database. Deleting local reader files alone does not delete provider data or stored rows.

## Repeated installs and updates

Review newer releases in a separate checkout and compare them with your local source. Preserve stream IDs to retain checkpoints. See [file conflicts](/cli/add/#file-ownership-and-conflicts).

### Existing installs

To switch copied source and fixture imports, follow the [Sync plugin upgrade guide](/plugins/sync/#upgrade-from-the-ingest-plugin).

To repeat an installation, use its [original registry and version](/cli/add/#file-ownership-and-conflicts).

## Custom registries

Use a registry catalog, a built item URL, or a local built item:

```sh
bunx chkit registry list --registry https://example.com/r/registry.json
bunx chkit add attio --registry ./my-registry-output
bunx chkit add https://example.com/r/attio/0.1.2.json
bunx chkit add ./my-registry-output/attio/0.1.2.json
```

Treat a third-party template as source code and dependencies to review. chkit supports the documented [registry format](/api-sync/registry-authoring/); a general shadcn UI item is not a chkit provider template.

## Related pages

- [Integrating ClickHouse with Attio](/integrations/attio/): setup, included resources, and sync semantics.
- [Integrating ClickHouse with Slack](/integrations/slack/): token access, raw messages, threads, and request pacing.
- [`chkit add`](/cli/add/): installation flags and conflict behavior.
- [`chkit registry`](/cli/registry/): discovery, inspection, and builds.
- [Publish a registry](/api-sync/registry-authoring/): author and host templates.
