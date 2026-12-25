---
title: Sync plugin reference
description: Configure chkit Sync (beta) with TypeScript readers and overlap-tolerant ClickHouse journal checkpoints.
sidebar:
  order: 5
---

`@chkit/plugin-sync` implements [chkit Sync (beta)](/sync/), the optional TypeScript layer for loading application API data into tables defined with chkit Schema.

Start with the [Sync quickstart](/api-sync/quickstart/) for a complete first sync. Read the [API sync model](/api-sync/) for stream and checkpoint concepts, or install the [authoring skill](/api-sync/agent-skill/) for a coding agent.

## Capabilities

- Runs finite pulls from application APIs into chkit-managed tables.
- Saves checkpoints in ClickHouse. Retries and overlapping runs can reread rows.
- Retries source requests with backoff, failure classification and provider cooldowns.
- Selects streams by exact tags so any external scheduler (cron, CI, Kubernetes) can drive it.

Create and change destination tables through [chkit Schema migrations](/tutorials/first-schema/) before running ingestion. Schema management works independently; registering this plugin adds ingestion commands and stream validation to the project.

## Plugin setup

Export tables and pipelines from `entry` or files matched by `schema` globs. Remove a pipeline's export to deactivate it.

Use a direct `clickhouse` connection for ingestion. A plugin-provided executor alone is insufficient.

```ts
// clickhouse.config.ts
import { defineConfig } from '@chkit/core'
import { sync } from '@chkit/plugin-sync'

export default defineConfig({
  entry: './src/chkit.ts',
  plugins: [sync()],
  clickhouse: { url: process.env.CLICKHOUSE_URL ?? '' },
})
```

### Upgrade from the ingest plugin

The transition release still accepts `@chkit/plugin-ingest` and its `/testing` entry point, `ingest()`, `chkit ingest`, and `chkit plugin ingest` as deprecated aliases. The old CLI forms print a deprecation notice to stderr. Existing config files and scheduled jobs can migrate independently.

1. Upgrade `chkit` and add `@chkit/plugin-sync` at the same version. If both package names are still in use, upgrade `@chkit/plugin-ingest` to that version too so both imports share a runtime.
2. Update imports in the config, source modules, and fixtures to `@chkit/plugin-sync` or `@chkit/plugin-sync/testing`. Replace the existing `ingest(options)` registration with `sync(options)`, keeping the same options. If you use `createIngestPlugin`, `IngestPlugin`, or `IngestPluginOptions`, switch to `createSyncPlugin`, `SyncPlugin`, or `SyncPluginOptions`.
3. Update scheduled invocations to `chkit sync` or `chkit plugin sync`. If a script checks the top-level CLI error envelope's `command` field, update it to expect `"sync"` when invoking `chkit sync`.
4. Remove the deprecated package once all project imports have moved. For a project that uses registry templates, see [existing template installs](/api-sync/templates/#existing-installs).

Keep the existing target, journal table, pipeline and stream IDs, and incremental strategy IDs and versions. The default journal remains `_chkit_ingestion_journal`. The rename requires no schema migration or checkpoint reset. The destination metadata columns, `ingestionColumns`, and `runIngestion` keep their existing names. The plugin identifier in `chkit plugin --json` and `chkit check --json` remains `ingest`.

### Journal and overlapping runs

Grant CREATE, SELECT and INSERT on the journal and destination tables.

With `clickhouse.cluster` set, `chkit sync run` creates the journal `ON CLUSTER` as one `ReplicatedMergeTree` shared by every replica and waits until each replica has it. A journal that is local to a node, replicated per shard, or missing on a replica fails the run before ingestion; chkit does not convert it.

For overlapping runs, choose destination keys that reconcile [replayed rows](/api-sync/operations/#overlapping-runs-and-checkpoint-recovery).

## Logging

Set `logger` in `clickhouse.config.ts` to receive structured records for run starts and finishes, stream outcomes, failures, budget exhaustion, and cancellations. The `Logger` interface exported by `@chkit/core` has `debug`, `info`, `warn`, and `error` methods. Each accepts a message and optional `LogFields` containing strings, numbers, booleans, or arrays of a single scalar type.

Send structured records to stderr or replace `emit` with an application log sink. Logger methods return `void`. The application handles transport and flushing.

```ts
import { defineConfig, type LogFields, type Logger } from '@chkit/core'
import { sync } from '@chkit/plugin-sync'

function emit(severity: keyof Logger, body: string, attributes?: LogFields) {
  process.stderr.write(`${JSON.stringify({ severity, body, attributes })}\n`)
}

const logger: Logger = {
  debug: (body, attributes) => emit('debug', body, attributes),
  info: (body, attributes) => emit('info', body, attributes),
  warn: (body, attributes) => emit('warn', body, attributes),
  error: (body, attributes) => emit('error', body, attributes),
}

export default defineConfig({
  entry: './src/chkit.ts',
  plugins: [sync()],
  clickhouse: { url: process.env.CLICKHOUSE_URL ?? '' },
  logger,
})
```

Use `runId` to correlate records from one run. Run starts include `cutoff` and `streamIds`. When a run returns a result, the finish record includes `ok`, `streams`, and `rows`. Stream records also carry `pipelineId`, `streamId`, and `namespaceId`. Backfills add `backfillId`.

Stream readers use the same logger through `context.logger`, for example `context.logger.debug('Fetched ticket page', { itemCount: page.items.length })`. Use `withLogFields(logger, fields)` from `@chkit/core` to bind extra context. Bound fields take precedence over fields supplied to an individual log call.

In human mode, the default logger prints stream progress and reader messages at `info`, `warn`, and `error`. With a configured logger, stream progress and reader messages go to that logger, including reader `debug` records. The CLI still prints the run summary and grouped error diagnostics to stdout.

With `--json`, the default logger is quiet and stdout carries the command result. Custom loggers also receive records in JSON mode, so direct them to stderr or another sink to keep stdout machine-readable.

For in-process execution, pass the logger to `runIngestion(request, { ...env, logger })`. When both `logger` and the legacy `log` callback are supplied, `logger` takes precedence. In-process runs without either option are quiet. Reader tests can pass a logger to `createReadContext` from `@chkit/plugin-sync/testing`.

## Writing a stream

A stream is a destination table plus a `read` generator. Fetching and mapping are ordinary code inside `read`; each yielded chunk carries rows already shaped for the table.

```ts
// src/chkit.ts
import { table } from '@chkit/core'
import { definePipeline, defineStream, ingestionColumns, paginate, timestampWindow } from '@chkit/plugin-sync'

export const tickets = table({
  database: 'crm',
  name: 'tickets',
  columns: [
    { name: 'id', type: 'String' },
    { name: 'updated_at', type: "DateTime64(3, 'UTC')" },
    { name: 'raw', type: 'String' },
    ...ingestionColumns,
  ],
  engine: 'ReplacingMergeTree(updated_at)',
  primaryKey: ['id'],
  orderBy: ['id'],
})

const ticketStream = defineStream({
  id: 'helpdesk.tickets',
  destination: tickets,
  tags: ['schedule:1h'],
  incremental: timestampWindow({
    // Re-read one hour of overlap; ReplacingMergeTree reconciles repeats.
    start: new Date(0),
    overlapMs: 3_600_000,
  }),
  async *read(context) {
    const pages = paginate({
      context,
      label: 'GET /tickets',
      fetchPage: async (cursor: string | undefined) => {
        const url = new URL('https://api.example.com/tickets')
        // This example assumes the provider supports both range parameters.
        url.searchParams.set('updated_since', context.selection.from.toISOString())
        url.searchParams.set('updated_before', context.selection.to.toISOString())
        if (cursor) url.searchParams.set('cursor', cursor)
        const response = await context.fetch(url, { headers: { Authorization: `Bearer ${process.env.HELPDESK_TOKEN}` } })
        const body = await response.json() as {
          data: Array<{ id: string; updated_at: string }>
          next_cursor: string | null
        }
        return { items: body.data, next: body.next_cursor ?? undefined }
      },
    })
    for await (const page of pages) {
      yield { rows: page.items.map((item) => ({ id: item.id, updated_at: item.updated_at, raw: JSON.stringify(item) })) }
    }
  },
})

export const helpdesk = definePipeline({ id: 'helpdesk', streams: [ticketStream], maxFetches: 4 })
```

For pagination, authentication and provider-specific errors, use a [provider client](/api-sync/readers/#requests-and-provider-clients) inside `read`.

An invalid selected stream or pipeline fails a sync command with exit code 2. `chkit check` also reports invalid definitions. Validate source credentials when the reader runs.

Add `ingestionColumns` to custom destination tables. The loader fills `_chkit_batch_id` and `_chkit_run_id`; ClickHouse sets `_chkit_ingested_at` at the physical insert.

Read rows from [`page.items`](/api-sync/readers/#pages-and-checkpoint-metadata). For safe retries, [choose a stable batch identity](/api-sync/loading/#batch-identity).

## Landing raw objects

Retain raw objects when the query shape may change and storage is affordable. Map in the reader when the destination schema is established. `rawTable` stores the returned provider object in a native `JSON` column beside a stable `id`; use `rawRows` to load a page and a SQL view to expose typed fields:

```ts
import { view } from '@chkit/core'
import { defineStream, paginate, rawRows, rawTable } from '@chkit/plugin-sync'

export const rawTickets = rawTable({ database: 'crm', name: 'tickets_raw' })

export const tickets = view({
  database: 'crm',
  name: 'tickets',
  as: `SELECT
  id AS ticket_id,
  raw.subject::String AS subject,
  raw.requester.email::String AS requester_email,
  arrayMap(t -> t.name::String, raw.tags[]) AS tags,
  parseDateTime64BestEffortOrNull(raw.updated_at::String, 3, 'UTC') AS updated_at
FROM crm.tickets_raw FINAL`,
})

const ticketStream = defineStream({
  id: 'helpdesk.tickets',
  destination: rawTickets,
  async *read(context) {
    const pages = paginate({
      context,
      fetchPage: async (cursor: string | undefined) => {
        const url = new URL('https://api.example.com/tickets')
        if (cursor) url.searchParams.set('cursor', cursor)
        const response = await context.fetch(url, {
          headers: { Authorization: `Bearer ${process.env.HELPDESK_TOKEN}` },
        })
        const body = await response.json() as {
          data: Array<{ id: string; [key: string]: unknown }>
          next_cursor: string | null
        }
        return { items: body.data, next: body.next_cursor ?? undefined }
      },
    })
    for await (const page of pages) yield { rows: rawRows(page.items, (ticket) => ticket.id) }
  },
})
```

The raw table uses `ReplacingMergeTree` to retain the latest ingested version per `id`. Query with `FINAL` to resolve repeats before background merges finish. Changes to an ordinary view can use retained fields without re-fetching the source. A materialized view needs a backfill to update stored results; fields you did not retain require a source re-fetch. See [Destinations and transformations](/api-sync/destinations/).

## Progress and checkpoints

| Strategy | Use when | Bookmark advances |
|---|---|---|
| none (full sync) | The source is small or has no change filter | Never; every run reads everything |
| `timestampWindow({ start, overlapMs })` | The API filters by an updated-since timestamp | To the run cutoff, after the whole window loaded |
| `cursorState({ id, version, parse })` | The provider owns the state: compound cursor, change token, page position | Whenever a yielded chunk carries `state` and its rows have been saved |

See [incremental syncs](/api-sync/incremental-syncs/) for overlap, backfill bounds and state compatibility. Use [`SourceContext`](/api-sync/readers/#use-an-sdk-when-it-helps) to share provider clients across strategies.

## Retry policy

Source requests retry transient errors with exponential backoff and jitter. See [retry boundaries](/api-sync/operations/#retry-boundaries) and [provider cooldowns](/api-sync/operations/#provider-quotas-and-pacing).

Set `sync({ retry: { retries: 2 } })` to allow two retries after each initial source request. Zero disables all source retries, including provider-directed waits. With retries remaining, waits that do not consume the count are still bounded by `maxRetryTime` and the execution budget.

Supported `retry` fields (all optional):

| Field | Default | Supported values |
|---|---|---|
| `retries` | `5` | Non-negative safe integer |
| `minTimeout` | `1000` | Finite milliseconds from `0` to `2147483647` |
| `maxTimeout` | `60000` | Finite milliseconds from `0` to `2147483647` |
| `randomize` | `true` | Boolean |
| `maxRetryTime` | `600000` | Finite non-negative milliseconds |

Unknown retry fields, including classifier hooks, are rejected. Unspecified fields retain their defaults. Registration options override factory options at the top level (a registration `retry` object replaces the factory `retry` object). For one run, [`--retries`](/cli/sync/#run-only) overrides only `retry.retries`, preserving other resolved retry settings. There are no stream or pipeline retry options.

## Commands

```sh
chkit sync list                       # streams in the loaded graph
chkit sync run                        # run every stream
chkit sync run --tag schedule:1h      # exact tag match; repeat --tag for AND
chkit sync run --tag stream:helpdesk.tickets
chkit sync status                     # committed checkpoint per stream
chkit sync doctor --tag stream:helpdesk.tickets
chkit sync repair --tag stream:helpdesk.tickets
chkit sync run --backfill jan --from 2026-01-01 --to 2026-02-01
```

See [`chkit sync`](/cli/sync/) for selection, [isolated backfills](/cli/sync/#backfills), exit codes and JSON output. Stop writers before [repairing a journal](/api-sync/operations/#review-and-materialize-journal-recovery).

[`chkit check`](/cli/check/) verifies that stream destinations declare the ingestion metadata columns.

## Delivery guarantee

Delivery is at least once. Choose a [destination](/api-sync/destinations/#current-state-or-history) that handles repeated records. See [batch identity](/api-sync/loading/#batch-identity) for deduplication limits and [execution budgets](/api-sync/operations/#execution-budgets) for shutdown behavior.

## Options

| Option | Default | Description |
|---|---|---|
| `journalTable` | `_chkit_ingestion_journal` | Append-only checkpoint journal in the configured database |
| `maxDurationSeconds` | `3600` | Execution budget, at most `2147483` seconds (about 24.8 days). Exhausting it ends the run as incomplete and keeps committed progress |
| `retry` | See [Retry policy](#retry-policy) | Execution-wide source retry settings |
| `prefetchBatches` | `1` | Mapped batches buffered between fetching and loading |

## Related pages

- [`chkit sync`](/cli/sync/): command flags, exit codes, and JSON output.
- [Destinations and transformations](/api-sync/destinations/): raw or shaped storage and where to map fields.
- [Loading and batching](/api-sync/loading/): loader choices, insert sizing, and concurrency defaults.
- [Scheduling and recovery](/api-sync/operations/): retry defaults, execution limits, and troubleshooting.
