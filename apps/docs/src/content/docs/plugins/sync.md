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
- Records independent run histories in an append-only ClickHouse journal, supporting overlapping executions.
- Records progress after writes succeed. A retry can reread rows from the last committed checkpoint.
- Retries source requests with backoff and failure classification; a rate-limited response pauses its pipeline's requests until `Retry-After`.
- Selects streams by exact tags so any external scheduler (cron, CI, Kubernetes) can drive it.

Create and change destination tables through [chkit Schema migrations](/tutorials/first-schema/) before running ingestion. Schema management works independently; registering this plugin adds ingestion commands and stream validation to the project.

## Plugin setup

Set `entry` in place of `schema` globs. chkit imports the entry module once and collects its exported tables and pipelines. Export a pipeline to activate it; remove its export to deactivate it.

Configure a direct `clickhouse` connection for ingestion. Host-provided executors, including the ObsessionDB workbench executor, do not provide the required JSON row encoding and per-insert deduplication settings.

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

The target needs CREATE, SELECT, and INSERT permissions for the journal and destination tables. ChKit stores checkpoints entirely in ClickHouse journal evidence.

With `clickhouse.cluster` set, `chkit sync run` creates the journal `ON CLUSTER` as one `ReplicatedMergeTree` shared by every replica and waits until each replica has it. A journal that is local to a node, replicated per shard, or missing on a replica fails the run before ingestion; chkit does not convert it.

Every run records its starting checkpoint and local event sequence. Event identity includes the run, so overlapping executions and stale reads cannot reuse another run's identities. Complete snapshot validation selects acknowledged progress from valid histories. Malformed tails are diagnosed and excluded; normal overlapping runs need no repair. A stale valid snapshot may replay work, so destination keys and versioning must reconcile repeats.

See [Scheduling and recovery](/api-sync/operations/#overlapping-runs-and-checkpoint-recovery) for execution and recovery behavior.

## Logging

Set `logger` in `clickhouse.config.ts` to receive structured records for run starts and finishes, stream outcomes, failures, budget exhaustion, and cancellations. The `Logger` interface exported by `@chkit/core` has `debug`, `info`, `warn`, and `error` methods. Each accepts a message and optional `LogFields` containing strings, numbers, booleans, or arrays of a single scalar type.

This config writes JSON log records to stderr. Replace `emit` with an application log sink to export them elsewhere. Logger methods return `void`. Sync contains sink errors, including thrown exceptions and rejected return values. The application owns transport and flushing.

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

`context.fetch` goes through the pipeline's request queue, retries only transient failures, aborts on cancellation or after 30 seconds, and throws `HttpError` for unsuccessful responses. Larger sources keep requests, credentials, and response parsing in a provider client built at the start of `read`; see [Readers and pagination](/api-sync/readers/#requests-and-provider-clients).

Importing a definition never throws, so schema commands such as `generate` and `migrate` keep working while an ingestion definition is invalid. An invalid stream or pipeline definition fails when a sync command selects it, with exit code `2`, and `chkit check` reports it. Source configuration and credentials are checked by the reader when its stream runs.

Add `ingestionColumns` to custom destination tables. The loader fills `_chkit_batch_id` and `_chkit_run_id`; ClickHouse sets `_chkit_ingested_at` at the physical insert.

`paginate` returns complete pages shaped as `{ items, next, metadata? }`, including empty and terminal pages; a `fetchPage` result without an `items` array fails the stream. Use `page.items` for rows. Pass checkpoint candidates from metadata explicitly to a yielded chunk's `state` when using `cursorState`; metadata itself is not persisted. See [Readers and pagination](/api-sync/readers/#pages-and-checkpoint-metadata).

Batch identity decides whether a retry is deduplicated. By default it includes a content hash of the rows, which prefers a possible duplicate over suppressing rows that changed between attempts; a field like `synced_at: new Date()` therefore defeats retry deduplication. When a chunk covers a stable source interval, declare it with `id` (for example `yield { rows, id: \`page:${cursor}\` }`): the chunk then becomes its own write unit and its identity ignores row content.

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

`timestampWindow` starts its first sync at `start`. Later runs begin at the committed watermark minus `overlapMs` (zero by default). Explicit backfill bounds take precedence. For custom lower bounds, use `timestampWindow({ from: ({ watermark, cutoff }) => ... })` instead. Both forms retain the same checkpoint format and only advance after the entire window is saved.

Provider clients can accept the exported `SourceContext` type, containing `fetch`, `attempt`, and `signal`. `ReadContext` extends it with the stream selection and checkpoint, so readers can pass their context directly without coupling clients to checkpoint generics.

With `cursorState`, `state` on a chunk must be the complete state that is safe to resume from once every row up to that chunk is saved. Omit it when you cannot make that claim; the run then restarts from the previous checkpoint after a failure.

A checkpoint records its strategy id and version. Changing either makes the next run fail rather than reinterpret old state.

## Retry policy

Requests use [`p-retry`](https://github.com/sindresorhus/p-retry) with exponential backoff and jitter. A provider's `Retry-After` pauses every request of the pipeline until then; when it is at least `minTimeout`, it does not consume the configured retry count. Retry waits release fetch and load capacity for other streams.

Only transient failures are retried: network error codes, timeouts, and retryable HTTP statuses. Only requests made with `context.fetch`, `context.attempt`, or a `paginate` page are retried. Any other failure fails the stream, whatever its type, and the next run resumes from the latest committed checkpoint. See [retry boundaries](/api-sync/operations/#retry-boundaries).

Configure this execution-wide policy with `sync({ retry: { retries: 2 } })`. It applies independently to every source attempt (`context.fetch`, `context.attempt`, and pagination), across all selected streams; it is not a shared pool of retries for the run. `retries` counts retries after the initial attempt. Setting it to `0` disables all source retries, including provider-directed retries. With retries enabled and count remaining, provider-directed waits that do not consume the count remain bounded by `maxRetryTime` and the execution duration.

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

Every stream also carries the derived tags `pipeline:<id>` and `stream:<id>`; declared tags cannot use those prefixes. `schedule:<cadence>` is a convention only: chkit never interprets it. A `--tag` filter that matches nothing fails before any work runs.

A backfill uses its own checkpoint namespace, so it never moves the scheduled bookmark. Reusing its ID reuses that state, but resumption depends on the strategy: explicit timestamp bounds take precedence over the watermark and reread that range. The bundled `fullSync()` and `cursorState()` strategies do not interpret date bounds; custom provider strategies may honor or reject them. See the source's documentation and [Backfill source data](/api-sync/operations/#backfill-source-data).

`doctor` reads and validates evidence without changing tables. `repair` previews recovery by default. After reviewing the plan, pass its fingerprint to `repair --apply <fingerprint>` with exactly one selected stream. Add `--backfill <id>` to either command to inspect or repair that historical namespace. With writers stopped, repair preserves evidence and materializes a separately validated journal. Set `sync({ journalTable: '<replacementTable>' })` to the returned table before restarting writers; activation is explicit. Uncertain work may be replayed. See the [command reference](/cli/sync/#repair) for details.

`chkit check` verifies that every stream destination carries the ingestion metadata columns. See [`chkit sync`](/cli/sync/) for the full flag reference, exit codes, and JSON output.

## Delivery guarantee

Ingestion is at-least-once. The loader inserts batches with stable `insert_deduplication_token` values. ClickHouse suppresses retries after a lost acknowledgement when the table's engine, settings, and deduplication window support it. Pick a destination engine that reconciles repeats for your data, for example `ReplacingMergeTree` keyed by the provider ID.

Successful syncs start a new batch identity cycle, recorded by the existing journal. Failed or interrupted syncs retain their cycle for replay. This also applies to full syncs, which have no incremental bookmark.

The duration budget bounds journal operations as well as readers. Shutdown gives unfinished readers or writes up to five seconds to settle. Terminal journal appends are bounded by the duration budget while the run is live. After cancellation or budget exhaustion, each one gets a separate five-second limit. Interrupted writes never count as successful ingestion.

Stopping the wait does not cancel foreign code that ignores its signal. Such requests or loads retain their pipeline permits until they settle, so a sibling can exhaust its budget while waiting for capacity. Source services belong to their reader: retained `context.fetch` and `context.attempt` calls reject after it ends, and unfinished operations cannot schedule further retries after that point.

Overlapping processes record independent histories. Scheduler concurrency controls limit resource use; a stale valid read may replay acknowledged work. ChKit validates journal facts before using their checkpoint.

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
