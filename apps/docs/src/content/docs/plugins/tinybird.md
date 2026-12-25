---
title: Tinybird Plugin
description: Translate a Tinybird project into chkit tables, materialized views, refreshable materialized views and typed queries, with a report of what does not translate.
sidebar:
  order: 4
---

`@chkit/plugin-tinybird` imports schema definitions and typed queries from a local Tinybird (Forward) project.

## What it does

- Translates datasources into `table()` definitions: columns with types, defaults and codecs, engine and engine parameters, partition, sorting and primary keys, TTL, settings (including the `ttl_only_drop_parts = 1` Tinybird adds) and skip indexes.
- Translates materialized pipes into `materializedView({ to, as })`, resolving multi-node pipes into the single SELECT Tinybird sends to ClickHouse.
- Translates copy pipes into refreshable materialized views, mapping `COPY_SCHEDULE` and `COPY_MODE` to `REFRESH EVERY … OFFSET …` and `APPEND`.
- Translates endpoints into [typed queries](/schema/queries/).
- Reports every object it does not translate, with the reason, in the command output, the JSON report and the head of the generated schema file.

## How it fits your workflow

1. Point the plugin at the Tinybird project folder (the one with `tinybird.config.json`, or the datafiles).
2. Run `chkit plugin tinybird import`. It writes a schema file and, when an endpoint translates, a queries file.
3. Review the not-translated list and handle those objects by hand.
4. Run [`chkit generate`](/cli/generate/) and [`chkit migrate`](/cli/migrate/) against the target ClickHouse.

## Plugin setup

```ts
import { defineConfig } from '@chkit/core'
import { tinybird } from '@chkit/plugin-tinybird'

export default defineConfig({
  schema: './src/db/schema/**/*.ts',
  outDir: './chkit',
  plugins: [
    tinybird({
      project: './tinybird',
      database: 'analytics',
      outFile: './src/db/schema/tinybird.ts',
      queriesOutFile: './src/db/queries/tinybird.ts',
    }),
  ],
  clickhouse: {
    url: process.env.CLICKHOUSE_URL ?? 'http://localhost:8123',
  },
})
```

## Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `project` | `string` | `.` | Tinybird project folder. `tinybird.config.json` `folder` is honoured |
| `database` | `string` | `default` | ClickHouse database every imported object is created in |
| `outFile` | `string` | `./src/db/schema/tinybird.ts` | Schema file to write |
| `queriesOutFile` | `string` | `./src/db/queries/tinybird.ts` | Typed queries file, written when at least one endpoint translates |
| `reportFile` | `string` | — | Write the import report (every object, its outcome and reasons) as JSON |
| `overwrite` | `boolean` | `false` | Overwrite existing output files |
| `maxDepth` | `number` | `3` | Folder levels scanned, as `tb --max-depth` (3 is the `tb build` default) |

The import reads only local files; it does not connect to Tinybird or ClickHouse.

## Commands

### `chkit plugin tinybird import`

| Flag | Required | Description |
|------|----------|-------------|
| `--project <dir>` | No | Tinybird project folder |
| `--database <name>` | No | ClickHouse database for the imported objects |
| `--out-file <path>` | No | Schema file to write |
| `--queries-out-file <path>` | No | Typed queries file to write |
| `--report <path>` | No | Write the import report as JSON |
| `--max-depth <n>` | No | Folder levels to scan, for a project built with `tb --max-depth <n>` |
| `--force` | No | Overwrite existing output files |
| `--dryrun` | No | Print the result without writing files |

The command exits `0` when the import ran, also when some objects do not translate; `1` when a datafile cannot be read; `2` when an output file exists and `--force` is not set. With `--json` it prints `{ ok, command, outFile, queriesOutFile, counts, entries, copyFallbacks, dryrun }`.

## Translation rules

### Datasources

| Datafile | chkit |
|----------|-------|
| `SCHEMA` column `` `name` Type `json:$.path` DEFAULT expr CODEC(...) `` | column with `type`, `default: { expression }` and `codec`; the JSONPath is ingestion only and is noted in the report |
| `ENGINE` and `ENGINE_VER`, `ENGINE_IS_DELETED`, `ENGINE_COLUMNS`, `ENGINE_SIGN`, `ENGINE_VERSION` | `engine`, with the parameters in the order Tinybird passes them, e.g. `ReplacingMergeTree(ver, is_deleted)` |
| `ENGINE_SORTING_KEY`, `ENGINE_PRIMARY_KEY`, `ENGINE_PARTITION_KEY`, `ENGINE_TTL` | `orderBy`, `primaryKey`, `partitionBy`, `ttl` |
| `ENGINE_SETTINGS` | `settings`, plus `ttl_only_drop_parts = 1` where Tinybird adds it: when the TTL is one `column ± interval` on the partition column and the interval is at least the partition period |
| `INDEXES` | `indexes` |

### Kafka datasources

For `KAFKA_CONNECTION_NAME`, the imported table includes `__value String`, `__topic LowCardinality(String)`, `__partition Int16`, `__offset Int64`, `__timestamp DateTime`, `__key String` and, with `KAFKA_STORE_HEADERS true`, `__headers Map(String, String)` after the `SCHEMA` columns.

:::caution
Set up ingestion separately using a [Kafka engine table](/schema/kafka/) with a materialized view, [Sync](/plugins/sync/) or your own inserts. The import does not consume the topic. ObsessionDB has no Kafka CDC.
:::

### Materialized pipes

The materialized view takes the pipe name and writes to its `DATASOURCE`.

### Copy pipes

The copy becomes a refreshable materialized view named after the pipe, `TO` the `TARGET_DATASOURCE`, with `APPEND` for `COPY_MODE append` (the default) and without it for `replace`, and `EMPTY`, because Tinybird does not copy on deploy. `COPY_SCHEDULE` translates when ClickHouse fires at the same instants:

| Cron | Refresh |
|------|---------|
| `*/N * * * *` (N divides 60) | `EVERY N MINUTE` |
| `M * * * *` | `EVERY 1 HOUR OFFSET M MINUTE` |
| `M */N * * *` (N divides 24) | `EVERY N HOUR OFFSET M MINUTE` |
| `M H * * *` | `EVERY 1 DAY OFFSET H HOUR M MINUTE` |
| `M H * * D` | `EVERY 1 WEEK OFFSET …` (weeks start on Monday) |
| `M H DOM * *` (DOM up to 28) | `EVERY 1 MONTH OFFSET (DOM-1) DAY …` |

:::caution
ClickHouse aligns `REFRESH` to the server timezone; Tinybird runs schedules in `Etc/UTC`. Run the target server in UTC, or adjust the offsets.
:::

`@on-demand` copies and other crons (ranges, lists, a month field, days 29–31) are not translated: a refreshable view would run on a schedule Tinybird never had. The report keeps their resolved SELECT and target (`copyFallbacks`) so they can run as `INSERT INTO <target> <select>` from a scheduler.

### Endpoints

Use the exported `query` named after the pipe. Reserved names and collisions with module names get an `_endpoint` suffix. Supply each parameter unless it has a default, even when the template combines `required=True` with a default.

Translated param types: `String`, `Int8`–`Int64`, `UInt8`–`UInt64`, `Float32`, `Float64`, `Date`, `DateTime`, `DateTime64`. Endpoints with control flow (`{% if %}`), `defined()`, `column()`, `Array()`, `Boolean()`, or a param declared twice with different defaults are reported as not translated.

### Not translated

- `ENGINE_SAMPLING_KEY`: the importer skips this datasource. Declare [`sampleBy`](/schema/dsl-reference/#sampling-in-typescript) manually. Pipes that read such a datasource are not translated either.
- Templated SQL in materialized and copy pipes, reads of Tinybird service datasources (`tinybird.*`) and of other workspaces.
- Ingestion (Events API, Kafka consumers, connectors, JSONPaths at runtime), tokens, sinks and connection files. Kafka and connector datasources still translate as tables.
- Datafiles `tb build` does not read: deeper than the scan depth (`maxDepth`, 3 by default), under a top-level entry whose name starts with `vendor` (other workspaces' datasources), or hidden. Each is listed as skipped with the reason.
- Commands that use environment substitution (`$VAR`, `${VAR}`), which Tinybird evaluates at build time.

## Parity with Tinybird

Before switching traffic, compare the generated schema, copy schedules and endpoint results with the Tinybird project. Test endpoints with both default and explicit parameters.

## Common workflows

**Preview an import:**

```sh
chkit plugin tinybird import --project ./tinybird --database analytics --dryrun
```

**Import, then plan the migration:**

```sh
chkit plugin tinybird import --project ./tinybird --database analytics --report ./tinybird-import.json
chkit generate --name import_tinybird
chkit migrate --apply
```

**List what did not translate:**

```sh
chkit plugin tinybird import --dryrun --json | jq '.entries[] | select(.status == "untranslatable")'
```

## Related pages

- [`chkit plugin`](/cli/plugin/) — run plugin commands
- [Pull plugin](/plugins/pull/) — import a live ClickHouse schema instead of Tinybird datafiles
- [Schema DSL reference](/schema/dsl-reference/) — `table`, `materializedView` and refresh options
- [`chkit generate`](/cli/generate/) — plan the migration for the imported schema
