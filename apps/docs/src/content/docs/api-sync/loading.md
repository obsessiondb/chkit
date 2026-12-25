---
title: Loading and batching
description: Choose direct inserts or opt-in staged deduplication, with explicit identity, concurrency and recovery limits.
---

A loader writes the rows yielded by the reader, whether they contain raw objects or mapped columns.

## Start with the default loader

- Omit `loader`, as in the [quickstart](/api-sync/quickstart/), for `simpleLoader()`: cheap, direct, at-least-once inserts with ingestion metadata.
- Native retry deduplication depends on the engine and its [deduplication window](#batch-identity). Changing insert size during replay can duplicate rows.
- Use it for raw or shaped rows when duplicates are acceptable or reconciled downstream. Mapping, embedded children, SDKs and concurrency tuning do not require another loader.

## Opt into staged deduplication

- Choose `stagedLoader` for immutable observations with stable keys, overlapping reads or retries beyond native token retention.
- It stages a logical batch, selects one whole-row winner per key, then publishes only keys absent from the destination. Progress follows publication, never staging.
- Do not use insert-if-absent for mutable current state or deletions; choose a replacing-table/read model or another update strategy. Neither bundled loader atomically replaces a snapshot.

### Identity and winners

| Identity | Example | Meaning |
|---|---|---|
| Entity | `['account_id', 'id']` | Keep the first published entity; later changed payloads are filtered out. |
| Version/content | `['account_id', 'id', 'version']` | Retain each distinct observation; a stable content hash can replace a source version. |
| Transport | `SourceChunk.id`, batch ID, physical query ID | Identify replay or one SQL operation, not logical record equality. |

- `winner: 'first' | 'last'` chooses one **whole row by input position within the logical batch**, across physical inserts—not the globally newest timestamp. Keep replay order stable, or sort bounded source units.
- Existing destination keys always win, even when payloads differ. Existing duplicates remain; TTL or deletion makes removed keys eligible again.
- Keys must be nonempty, distinct, writable, non-null scalar columns, explicitly supplied in every row. Defaults cannot invent identity; null payload fields are allowed independently.
- Supported types: `String`, `FixedString`, integers, `UUID`, `IPv4`/`IPv6`, `Date`/`Date32`, `DateTime`/`DateTime64`, and compatible `LowCardinality` wrappers. Nullable, float, decimal, compound, JSON, computed and ingestion-metadata keys are rejected.
- Equality follows stored ClickHouse types: `"01"` and `1` become the same `UInt64` key. Use exact strings or `bigint` outside JavaScript's safe integer range.

### Supported publication scope

- Use **plain `MergeTree` in an `Atomic` database on one pinned server**. Avoid load balancers. Keep `ingestionColumns` unchanged and exclude `EPHEMERAL` and Nested/dotted columns.
- Run all writers in **one process** using the same package instance, staged loader executor and key policy. Exclude direct writes and concurrent schema changes. The SQL user must see all keys, including recent writes.
- A failed publication can leave rows behind. Replay fills missing keys after the query terminates. Recover dependent materialized views separately because existing keys prevent replay of those rows.

### Cost and default timing

- Each batch requires a scratch table, extra writes, sorting and potentially a scan of all destination keys.
- `DEFAULT` expressions run at staging. Materialized and alias expressions and `_chkit_ingested_at` are evaluated again at publication. A default copying ingestion time keeps its staging value. Supply explicit values when timing matters.
- `maxRowsPerInsert` controls scratch insert size. Increasing `batchSize` reduces the number of scans but increases memory use and checkpoint latency. Changing batch boundaries can change which row wins.
- Exceeding resource limits or supplying malformed rows fails the load.

### Supply SQL capabilities explicitly

- The ordinary loader context stays insert-only. `createStagedLoaderExecutor` supplies stateless SQL access; custom executors must honor synchronous settings and return complete results.
- Grant SELECT and INSERT on the destination, CREATE/INSERT/SELECT/DROP for scratch tables in the same database, metadata and query log access, and permission to set synchronous writes, strict results and logging.
- Point the executor and journal at the same target and close the executor yourself. CLI `--config` does not override its connection.

### Minimal example

Migrate this destination with the [schema migration workflow](/tutorials/first-schema/), then run `bun sync-events.ts`. The two files form one example; replace the fixture reader with bounded provider pages.

```ts
// schema/events.ts
import { table } from '@chkit/core'
import { ingestionColumns } from '@chkit/plugin-sync'

export const eventVersions = table({
  database: 'analytics',
  name: 'event_versions',
  columns: [
    { name: 'account_id', type: 'String' },
    { name: 'event_id', type: 'String' },
    { name: 'version', type: 'String' },
    { name: 'payload', type: 'String' },
    ...ingestionColumns,
  ],
  engine: 'MergeTree()',
  orderBy: ['account_id', 'event_id', 'version'],
})
```

```ts
// sync-events.ts
import {
  createClickHouseDestination, createClickHouseJournal,
  createStagedLoaderExecutor, definePipeline, defineStream,
  runIngestion, selectStreams, stagedLoader,
} from '@chkit/plugin-sync'
import { eventVersions } from './schema/events.js'

const executor = createStagedLoaderExecutor({
  url: process.env.CLICKHOUSE_URL ?? 'http://localhost:8123',
  username: process.env.CLICKHOUSE_USER ?? 'default',
  password: process.env.CLICKHOUSE_PASSWORD ?? '',
  database: 'analytics',
})

const events = defineStream({
  id: 'account-a.events',
  destination: eventVersions,
  loader: stagedLoader({
    executor,
    keys: ['account_id', 'event_id', 'version'],
    winner: 'first',
    concurrency: 'single-process',
  }),
  async *read() {
    yield { rows: [
      { account_id: 'a', event_id: 'evt-1', version: '1', payload: '{"status":"created"}' },
      { account_id: 'a', event_id: 'evt-1', version: '1', payload: '{"status":"created"}' },
    ] }
  },
})
const pipeline = definePipeline({ id: 'account-a', streams: [events] })

try {
  const result = await runIngestion(
    { selected: selectStreams([pipeline], []), backfill: undefined },
    {
      destination: createClickHouseDestination(executor),
      journal: createClickHouseJournal({ executor, database: 'analytics', targetId: 'local-analytics' }),
    },
  )
  if (!result.ok) process.exitCode = 1
} finally {
  await executor.close()
}
```

### Recovery and cleanup

- If the server acknowledgement is missing, Sync checks `system.query_log` for completion or failure. Keep terminal events unsampled and retain them through recovery. An unknown outcome blocks further publication on that executor and leaves the scratch table in place. Reconcile the query before retrying.
- `reconciliationTimeoutMs` (default `30_000`, maximum `2_147_483_647`) limits each status check attempt. SQL may continue after timeout or cancellation.
- **Before restarting, stop the old process and wait for or terminate its publication queries.** Then replay from the journaled checkpoint.
- If cleanup fails or a crash leaves `_chkit_stage_*` tables, stop writers and inspect `system.tables` and active `chkit-stage-*` queries. Drop only confirmed abandoned tables.
- Receipts count accepted input `rows`, including duplicates. `writeUnits` counts publications. Empty batches report `none_required`.

## Tune insert size when needed

For smaller direct inserts, import `simpleLoader` from `@chkit/plugin-sync` and set `loader: simpleLoader({ maxRowsPerInsert: 20_000 })` on the stream. Keep sizing stable during recovery.

## Size the three boundaries

| Boundary | Control | Default | Choose based on |
|---|---|---|---|
| Source page/chunk | Provider request parameters and reader yields | Provider-specific | API response limits and memory |
| Load batch | Stream `batchSize` | `10_000` rows | Insert overhead versus checkpoint latency |
| Physical insert | `simpleLoader({ maxRowsPerInsert })` | `50_000` rows | ClickHouse request size and per-row payload size |

Use positive integer sizes. A source chunk can push a batch above `batchSize`. An explicit chunk `id` gives it its own batch. The loader can split a batch into multiple inserts.

Bound source pages too. The stream's [`budget.maxChunkRows`](/api-sync/operations/#execution-budgets) applies only after fetching and rejects oversized chunks.

## Concurrency and buffering

| Control | Scope | Default | Limits |
|---|---|---|---|
| `maxStreams` | Pipeline | `4` | Active readers, including partition readers |
| `maxFetches` | Pipeline | `4` | Active source request attempts |
| `maxLoads` | Pipeline | `2` | Active load attempts |
| `prefetchBatches` | Plugin/runtime | `1` | Queued batches between fetching and loading for each active reader |

For provider pacing and `Retry-After` behavior, see [Provider quotas and pacing](/api-sync/operations/#provider-quotas-and-pacing).

Buffer limits count batches. In addition to queued batches, allow memory for the batch being loaded, the next batch and the current source response. For wide rows, reduce page, batch and insert sizes. Each row must fit the runtime's JSON and string limits.

Honor the cancellation signal. A request or load that ignores it holds its slot until it settles, so other streams can exhaust their budgets waiting for capacity.

## Batch identity

Without a chunk `id`, batch identity includes row content. This prefers a possible duplicate over suppressing data that changed between attempts. Adding a volatile field such as `synced_at: new Date()` changes identity on replay; use destination-owned ingestion time instead.

<details>
<summary>Use explicit chunk identity only for stable source intervals</summary>

Set `SourceChunk.id` only when it identifies a stable logical source interval whose replay is the same write. It is not a record primary key or a checkpoint. Explicit IDs make a chunk its own load batch and exclude row content from its identity; an offset into a changing dataset is not necessarily a stable interval.

A successful sync starts a new batch identity cycle. Failed or interrupted syncs reuse the previous cycle for replay, including full syncs.

For `simpleLoader`, check the server's effective deduplication settings. Stock ClickHouse 26.3 defaults `non_replicated_deduplication_window` to `0` (off), `replicated_deduplication_window` to `10_000` blocks and `replicated_deduplication_window_seconds` to `3_600` seconds. Replays outside retention can duplicate rows or evict newer tokens.

</details>

## Custom loader contract

<details>
<summary>Extend publication only when direct inserts are insufficient</summary>

`LoaderFactory` is an extension interface for application code. There is no bundled snapshot-replacement or refreshing loader.

The executor constructs a loader for each batch attempt. Its context supplies `streamId`, `runId`, `table`, `destination`, and `signal`.

1. `write({ batchId, rows })` accepts the batch for direct writing or staging. Direct retry tokens should derive from stable write identity, not a new run ID or current time. Preserve runtime metadata and cancellation semantics; a scratch write is not publication.
2. `finalize()` returns `{ evidence, rows, writeUnits }` only after publication has completed. Use `clickhouse_ack` for acknowledged writes, or `none_required` when no write was needed. The executor trusts this receipt before journaling progress.
3. `abort(reason)` releases resources after failure. Already acknowledged direct writes cannot be withdrawn; replay must remain safe.

Use `context.destination.insert({ table, rows, token })` for direct ClickHouse writes. If a loader uses another publication mechanism, it must still establish the required write evidence before returning success. Do not claim durability for queued, fire-and-forget, or staged data.

Load attempts have a [separate retry budget](/api-sync/operations/#retry-boundaries), including for schema errors. A failed batch leaves the checkpoint unchanged, but some rows may already be present. Direct inserts require synchronous completion or an awaited async flush (`wait_for_async_insert=1`).

</details>

## Related pages

- [Destinations and transformations](/api-sync/destinations/): map rows without replacing the loader.
- [Incremental syncs](/api-sync/incremental-syncs/): when committed writes advance progress.
- [Test a source](/api-sync/testing/): simulate a failed write and replay.
