---
title: Test a source
description: Verify chkit Sync (beta) source selection, checkpoint safety, and replay with in-memory adapters.
---

Use fixture responses and the in-memory adapters to test source behavior before connecting the reader to a live destination.

## Choose the test boundary

| Boundary | Use for | Does not establish |
|---|---|---|
| Reader plus fixture client | Mapping, pagination termination, time bounds, and provider errors | Durable checkpoint ordering |
| `runIngestion` plus memory adapters | Commit ordering, failures, resumption, and selected stream behavior | Actual ClickHouse encoding, engine merges, or deduplication-window settings |
| An isolated development database | Schema compatibility, JSON encoding, and query results after replay | Every future provider response or production load profile |

Import the testing adapters from `@chkit/plugin-sync/testing`. `runIngestion`, `selectStreams`, and the ClickHouse runtime adapters are public APIs; embedding them means the host supplies the journal, destination, cancellation, and other runtime settings normally provided by the CLI.

## Fixture responses

Pass a `fetch` to `runIngestion` to answer the source's `context.fetch` requests. The pipeline factory from [Incremental syncs](/api-sync/incremental-syncs/#timestamp-windows) and its client stay exactly as in production; the test passes its own config with a fixture token:

```ts
const pipeline = createHelpdeskPipeline({ ...helpdeskConfig, baseUrl: 'https://helpdesk.example/', token: 'fixture' })
const result = await runIngestion({ selected: selectStreams([pipeline], []), backfill: undefined }, {
  journal: createMemoryJournal(),
  destination: createMemoryDestination(),
  fetch: async (url) => new URL(url).pathname === '/tickets'
    ? Response.json({ data: [{ id: 't1', updated_at: '2026-01-01T00:00:00Z' }], next_cursor: null })
    : new Response('not found', { status: 404 }),
})
```

Return a `503` to exercise a retried request, and a malformed body to check that validation fails the stream without retries. Pass `retry: { retries: 1, minTimeout: 0 }` to `runIngestion` so a retried request does not wait for the backoff.

For partitioned readers and readers bound to a pipeline Layer, use `runIngestion` with the memory adapters. The executor supplies the partition key, confirms publications and manages shared services.

To call an ordinary client or generator reader directly, for example to inspect chunks one at a time, build its context with `createSourceContext({ fetch })` or `createReadContext({ fetch, selection })` from `@chkit/plugin-sync/testing`. Requests behave as they do in a run, including `HttpError` for unsuccessful responses, but are not retried unless the options pass a `retry` policy.

## Example: a lost acknowledgement

Save as `src/ingestion.test.ts` and run `bun test src/ingestion.test.ts`. The memory destination accepts the second row, then the simulated transport reports failure. A new run must resume from the previous durable checkpoint and replay the ambiguous write without adding a duplicate:

```ts
import { expect, test } from 'bun:test'
import { cursorState, definePipeline, defineStream, rawRows, rawTable, runIngestion, selectStreams } from '@chkit/plugin-sync'
import { createMemoryDestination, createMemoryJournal } from '@chkit/plugin-sync/testing'

test('replays an acknowledged write whose response was lost', async () => {
  const source = [{ id: '1' }, { id: '2' }, { id: '3' }]
  const stream = defineStream({
    id: 'fixture.items',
    destination: rawTable({ database: 'default', name: 'items_raw' }),
    batchSize: 1,
    incremental: cursorState({
      id: 'fixture.offset', version: 1,
      parse(raw) {
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
          throw new Error('Invalid offset')
        }
        return raw
      },
    }),
    async *read({ state }) {
      // A fixed fixture has stable offsets; a mutable API may not.
      for (let offset = state ?? 0; offset < source.length; offset += 1) {
        yield { rows: rawRows(source.slice(offset, offset + 1), (item) => item.id), state: offset + 1 }
      }
    },
  })
  const pipeline = definePipeline({ id: 'fixture', streams: [stream] })
  const selected = selectStreams([pipeline], [])
  const journal = createMemoryJournal()
  const destination = createMemoryDestination()
  const failed = await runIngestion({ selected, backfill: undefined }, {
    journal,
    destination: {
      async insert(input) {
        await destination.insert(input)
        if (input.rows[0]?.id === '2') throw new Error('acknowledgement lost')
      },
    },
  })
  expect(failed.ok).toBe(false)
  expect((await journal.readCheckpoint(stream.id)).envelope?.state).toBe(1)

  const resumed = await runIngestion({ selected, backfill: undefined }, { journal, destination })
  expect(resumed.ok).toBe(true)
  expect((await journal.readCheckpoint(stream.id)).envelope?.state).toBe(3)
  expect(destination.tables.get('default.items_raw')?.map((row) => row.id)).toEqual(['1', '2', '3'])
}, 10_000)
```

The memory destination deduplicates tokens without a time limit. It does not model `ReplacingMergeTree` merges or the destination's real deduplication window; verify those against the intended ClickHouse target.

## Cases to cover for a real source

- Empty input, several pages, an empty page with a continuation, and a repeated continuation.
- Inclusive/exclusive timestamp boundaries, late updates, overlap, and explicit backfill bounds.
- Provider cursor expiration, malformed saved state, and terminal cursor behavior.
- Transient failures, rate limiting, permanent auth failures, and cancellation.
- Failure after rows are saved but before progress is journaled; reruns and later successful syncs.
- Missing fields, large records, current state versus history, and replay after a tombstone.
- Child edits/deletes that do not change the parent timestamp; a failed child fetch must not publish an incomplete root as complete.
- Deletion discovery and checkpointing; a partial reconciliation scan must not mark unseen records as deleted.

Start with `chkit sync list` to inspect exported streams without a database connection. Generate migrations to inspect the destination schema, then run `chkit check` after applying them to the development target. `check` has no `--offline` flag and can query ClickHouse. These checks do not prove that a provider reader or live table behaves correctly.

## Related pages

- [Readers and pagination](/api-sync/readers/): request and source contracts.
- [Incremental syncs](/api-sync/incremental-syncs/): durable state boundaries.
- [Scheduling and recovery](/api-sync/operations/): interpret production outcomes.
