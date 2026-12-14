---
title: Readers and pagination
description: Fetch bounded pages, then add child collections and provider-specific behavior as needed.
---

A Sync reader fetches provider data and submits bounded chunks shaped for its destination table. Declare an Effect reader with `Sync.defineStream` or an async generator with `defineStream`.

## Effect readers

Install the optional Effect peer with `bun add effect@^4.2.1`. The Sync plugin configuration and CLI commands work with both reader styles. Import the native authoring API from `@chkit/plugin-sync/effect`.

This reader syncs an append-only provider feed. Each page contains `items`, a durable `nextOffset` after its last item, and a `hasMore` flag.

```ts
import { rawTable } from '@chkit/core'
import { definePipeline } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

export const tickets = rawTable({ database: 'helpdesk', name: 'tickets' })

const pageSchema = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
  nextOffset: Schema.Number,
  hasMore: Schema.Boolean,
})

export const helpdesk = definePipeline({
  id: 'helpdesk',
  streams: [Sync.defineStream({
    id: 'helpdesk.tickets',
    destination: tickets,
    incremental: Sync.cursorState({
      id: 'helpdesk.offset',
      version: 1,
      schema: Schema.Struct({ offset: Schema.Number }),
    }),
    read: ({ state, emit, checkpoint }) => Effect.gen(function* () {
      let offset = state?.offset ?? 0
      while (true) {
        const page = yield* Sync.requestEffect('tickets.list', { replay: 'safe' },
          HttpClient.get('https://helpdesk.example/tickets', { urlParams: { offset } }).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(pageSchema)),
          ),
        )
        if (page.items.length === 0 && !page.hasMore) return
        if (page.nextOffset <= offset) return yield* Effect.fail(new Error('Offset did not advance'))
        yield* emit(page.items.map((raw) => ({ id: raw.id, raw })))
        yield* checkpoint({ offset: page.nextOffset })
        if (!page.hasMore) return
        offset = page.nextOffset
      }
    }),
  })],
})
```

- `emit(rows, { state, id })` submits rows and an optional candidate state. It waits for the consumer to pull again. Normal batching and read-ahead apply. Supply a stable `id` only for an interval whose replay denotes the same logical write.
- `checkpoint(state)` flushes pending rows and waits for covering sink evidence and a confirmed journal append. When there are no pending rows, it submits a zero-row checkpoint fact behind earlier batches. Journal or sink failure and run cancellation interrupt the waiting reader. Checkpoint calls count toward the source chunk budget.
- Emit sequentially in each reader. Sync checks the size and snapshots native rows before submission. Use plain data, including objects, arrays, standard `Date` and `Map` values, and bigints. Object fields use own enumerable string keys, and map keys use strings, numbers, or bigints. Map class instances, accessors, and custom `toJSON` serializers to their stored values before emitting. Sync rejects a chunk that still contains one of these values. For an Effect `Stream` of bounded pages, use `yield* Stream.runForEach(pages, (page) => emit(page.rows))`. Concurrent emissions into one reader are rejected.
- `Sync.cursorState` decodes committed state and encodes candidates with the supplied Schema. Its encoded representation must be JSON-compatible. Keep the strategy ID, version, and encoded shape stable when moving an existing reader to Effect.
- `emit`, `checkpoint` and `commit` fail with `PublicationError` only before submission. Check `operation` and `reason` (`concurrent`, `invalid_id`, `invalid_state`, `invalid_rows` or `too_many_rows`) to correct local input. The executor owns loader retries and journal confirmation. Sink or journal failure, cancellation and exhausted budgets stop the reader independently of its typed error handlers.
- To read ClickHouse, pass an existing core query to `Sync.query(definition, params)` and provide `Sync.QueryClient` with `Effect.provideService`. It uses the client's connection pool and the fiber's cancellation signal. Provider retry policy and cooldowns do not apply to ClickHouse queries.

A native reader closes its Effect scope on exit. At normal EOF, scope cleanup must finish within five seconds before Sync flushes the final buffered batch and records success. Cleanup failure or timeout fails the stream. On interruption the reader body unwinds before its enclosing scope releases resources. Body unwind and scope release share one five-second grace. A timeout preserves the original failure, cancellation or budget outcome. If the body is still unwinding at the end of the grace, its scope stays open until it exits.

Using a checkpoint on every page trades batching throughput for finer recovery. To keep normal batching, attach a candidate to `emit` or use the stream strategy's completion state. If an emitted interval needs an ID and a durable barrier, keep the same interval ID and account for the extra zero-row fact when switching reader styles.

### Native requests

Choose `replay: 'safe'` only when repeating the operation cannot cause harm. Use `'never'` for a paid or otherwise non-repeatable call, even when the failure looks transient. Both policies respect provider cooldowns. A later run can still repeat the operation. Use provider idempotency keys for paid calls where available. Supply a static dotted label of up to 64 characters, such as `tickets.list`. Never build it from user data. New requests record `request` for paths, URLs or invalid labels. Keep pagination, publication and checkpoints outside each request.

`Sync.requestEffect(label, options, program)` provides an attempt-local `HttpClient` and `Scope`. Construct generated clients inside the program. Use the supplied client for one send per attempt. Redirects, nested scheduling and second sends are rejected. Disable SDK retries. Global fetch, a separately provided transport or a client built earlier can bypass these guarantees.

- By default the client rejects non-2xx before body decoding. Unhandled `HttpClientError` becomes a redacted `RequestError`. Other typed failures, including schema errors, stay in the program's error channel.
- Set `status: 'manual'` to decode modeled errors or handle a missing record. The client sees 4xx and 5xx and retains its own error types. Returning success accepts the result. Fail the effect to apply retry policy.
- Sync observes status and `Retry-After` before decoding. On failure, 429 applies a cooldown when specified, 408, 425 and 5xx are transient, and other statuses including 2xx decode failures do not retry by default. Before headers, Sync classifies the original transport error before mapping. Known network resets and timeouts are transient. Unrecognized failures stop the request by default. A disconnect or timeout while reading a 2xx body is transient. Invalid JSON or a schema mismatch after a complete read is permanent. To remap a provider quota, supply `classify: (error, facts) => isQuota(error) ? { kind: 'rate_limited' } : facts.classification`. A rate limit uses the observed `Retry-After` unless you supply `retryAfterMs`, including zero. Defects and interruptions bypass classification.
- Decode before returning. The permit covers body consumption and scope cleanup. Sync does not clone this response. JSON and text decoders still buffer a full body, so bound page sizes. The transport timeout is 30 seconds. On cancellation the reader has five seconds to unwind before Sync warns. Unfinished cleanup or transport can keep the permit and reader resources occupied beyond that grace.

For Promise SDKs use `Sync.request(label, { replay, mapError }, async (signal, fetch) => ...)`. Sync classifies before calling `mapError(cause)`. Omit it for `RequestError`. The bound fetch rejects unsuccessful statuses unless `status: 'manual'` is set. The existing `classify(cause)` option replaces mapping and classification together and retains raw responses. `Sync.fetch(url, init, { replay })` checks status for a single call. The default and mapped Promise forms allow one bound fetch per attempt. A legacy callback with explicit `classify` may send sequential requests only with `replay: 'safe'` outside a quota group. For `'never'` or a quota group, the bound fetch allows one send and exposes redirects to that callback. `Sync.fetch` rejects redirects in those cases. These Promise transports buffer responses so callers can read them after the permit is released.

New request diagnostics omit URLs, headers and bodies. Keep custom errors and logging free of secrets. Explicit Promise classifiers control their own diagnostics, and legacy `HttpError` retains response text in process. Even with `status: 'manual'`, a reader can catch the mapped domain error, but Sync reports the HTTP status in place of the domain message for an unhandled typed failure. The journal retains status and retry timing when available. Without an HTTP status, default and mapped Promise failures report the failure class and the static dotted operation name if valid. Programmer defects can surface their own messages, so keep them free of sensitive data.

## Partitioned readers

Use `Sync.definePartitionedStream` when a bounded inventory of accounts or resources shares one destination and each key needs its own checkpoint. This example receives one mailbox alias and resumes from that mailbox's committed offset.

```ts
import { rawTable } from '@chkit/core'
import { definePipeline } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'

const messages = rawTable({ database: 'mail', name: 'messages' })
const pageSchema = Schema.Struct({
  messages: Schema.Array(Schema.Struct({ id: Schema.String })),
  nextOffset: Schema.Number,
  hasMore: Schema.Boolean,
})

export const mail = definePipeline({
  id: 'mail',
  maxStreams: 2,
  maxFetches: 4,
  requestLimits: { mail: { maxConcurrent: 2, minIntervalMs: 100 } },
  streams: [Sync.definePartitionedStream({
    id: 'mail.messages',
    destination: messages,
    partitions: {
      keys: ['billing', 'support'],
      maxKeys: 20,
      requestGroup: 'mail',
      cooldown: 'partition',
    },
    incremental: Sync.cursorState({
      id: 'mail.offset',
      version: 1,
      schema: Schema.Struct({ offset: Schema.Number }),
    }),
    read: ({ partitionKey, state, commit }) => Effect.gen(function* () {
      let offset = state?.offset ?? 0
      while (true) {
        const url = new URL(`https://mail.example/mailboxes/${partitionKey}/messages`)
        url.searchParams.set('offset', String(offset))
        const response = yield* Sync.fetch(url, undefined, { replay: 'safe' })
        const page = yield* Effect.tryPromise(() => response.json())
          .pipe(Effect.map(Schema.decodeUnknownSync(pageSchema)))
        if (page.messages.length === 0 && !page.hasMore) return
        if (page.nextOffset <= offset) return yield* Effect.fail(new Error('Offset did not advance'))
        yield* commit(
          page.messages.map((raw) => ({ id: `${partitionKey}:${raw.id}`, raw })),
          { id: String(offset), state: { offset: page.nextOffset } },
        )
        if (!page.hasMore) return
        offset = page.nextOffset
      }
    }),
  })],
})
```

- `partitions.keys` also accepts `(signal: AbortSignal) => readonly Key[] | Promise<readonly Key[]>`. Dynamic discovery runs once per selected stream for run and list. Use an inventory or configuration source and honor the signal. Provider data requests belong in the reader so they share [request limits](/api-sync/operations/#provider-quotas-and-pacing).
- `maxKeys` is required and ranges from 1 to 10,000. A key is a stable non-secret alias, from 1 to 128 ASCII letters, digits, underscores, dots, colons or hyphens, starting with a letter or digit. Keep each alias byte-for-byte stable across runs. Changing its case or spelling opens a new checkpoint namespace. Discovery rejects duplicates and aliases that differ only by case. Canonicalize provider mailbox identifiers using the provider's own equivalence rules before mapping them to aliases. Keep credentials and email addresses out of aliases.
- `commit(rows, { id, state })` submits one logical source interval and waits for a supported sink receipt and a confirmed journal append. Use the same interval ID for a replay of the same write. Keep each commit and subsequent page read sequential in the reader. A full-sync reader passes `state: undefined`. A cursor reader can commit an empty page with a new state.
- `maxStreams` limits active readers across the pipeline. `budget.maxChunks` and `budget.maxChunkRows` apply to each key. The dispatcher prefers keys with the oldest recorded attempt, including failed attempts, so a run that hits its deadline does not keep starting with the same successful keys. Key failures preserve committed progress and allow siblings to continue. A staged loader can fence publication to its whole destination while an earlier publication remains uncertain.
- Ordering and request limits apply within one execution. Schedule one writer per namespace. A process that loses an acknowledgement can replay from the last durable checkpoint. Destination deduplication depends on the configured loader and its retention window.

A partitioned definition uses a fresh logical stream ID when converting an existing compound checkpoint. Keep the old reader and its compound state in the sequential stream until a reviewed cutover with stopped writers and an explicit replay or state transfer. Sync rejects switching between partitioned and unpartitioned definitions when either history already exists for that logical ID, including failed runs and backfills. Independently named streams can keep their current IDs and checkpoint namespaces.

Use [partition selection and recovery](/cli/sync/#stream-selection) for operational commands and backfills.

### Shared Effect services

Use `Sync.definePipeline({ id, layer, streams })` to supply a typed Effect Layer to native readers. The `streams` callback receives `defineStream` and `definePartitionedStream` bound to that pipeline. For example, a `Layer.succeed(Sync.QueryClient, client)` supplies the client to all of its native readers. The pipeline acquires the layer on demand once per run. Reader scopes release their own resources first. A reader that keeps unwinding after the shutdown grace retains shared services until its scope closes.

## Generator readers

A generator reader declared with `defineStream` uses its context to fetch provider data and yields bounded chunks shaped for its destination table. Treat yielded rows as immutable.

## Requests and provider clients

Send requests with `context.fetch`. It goes through the pipeline's request queue, retries only transient failures with backoff and `Retry-After`, aborts when the run is cancelled or after 30 seconds, and throws `HttpError` for unsuccessful responses. For a paginated endpoint, use `paginate({ context, fetchPage })`. A `context.fetch` inside `fetchPage` shares the page's permit and retry policy. Each attempt accepts one nested request at a time and rejects concurrent nested calls.

Keep everything that touches HTTP in one provider client: configuration, credentials, URLs, authentication headers, pagination, and response parsing. Build the client at the start of `read`. Schema commands such as `generate` and `migrate` import the same module, but never run a reader, so they need neither credentials nor valid sync settings. A missing credential or an invalid setting fails that stream before its first request and is not retried. Readers then only call client methods and turn provider objects into chunks.

Use `context.attempt` for source operations that are not plain HTTP requests, such as an SDK call. Requests made with the global `fetch` bypass the request queue and retries, so any failure there fails the stream. See [retry boundaries](/api-sync/operations/#retry-boundaries).

## A reusable page client

This example assumes a provider contract: `GET /tickets` accepts `updated_since`, `updated_before`, and `cursor`, and returns `{ data: Ticket[], next_cursor: string | null }`. Replace the parameters and response parsing to match the provider's documentation. `HELPDESK_API_URL` is the API base URL, including a trailing slash; `HELPDESK_TOKEN` is its bearer token.

Create `src/sources/helpdesk-client.ts`:

```ts
import { paginate, type SourceContext } from '@chkit/plugin-sync'
import { z } from 'zod'

export const helpdeskConfig = {
  baseUrl: process.env.HELPDESK_API_URL,
  token: process.env.HELPDESK_TOKEN,
}

const configSchema = z.object({
  baseUrl: z.url({ error: 'Set HELPDESK_API_URL.' }),
  token: z.string({ error: 'Set HELPDESK_TOKEN.' }).min(1, 'Set HELPDESK_TOKEN.'),
})
const ticketPage = z.object({
  data: z.array(z.looseObject({ id: z.string(), updated_at: z.string() })),
  next_cursor: z.string().nullable(),
})

export function createHelpdeskClient(context: SourceContext, config = helpdeskConfig) {
  const { baseUrl, token } = configSchema.parse(config)
  return {
    tickets: (range: { from: Date; to: Date }) => paginate({
      context,
      label: 'tickets.list',
      fetchPage: async (cursor: string | undefined) => {
        const url = new URL('tickets', baseUrl)
        url.searchParams.set('updated_since', range.from.toISOString())
        url.searchParams.set('updated_before', range.to.toISOString())
        if (cursor !== undefined) url.searchParams.set('cursor', cursor)
        const response = await context.fetch(url, { headers: { Authorization: `Bearer ${token}` } })
        const page = ticketPage.parse(await response.json())
        return { items: page.data, next: page.next_cursor ?? undefined }
      },
    }),
  }
}
```

The reader in [Incremental syncs](/api-sync/incremental-syncs/#timestamp-windows) builds this client and iterates `client.tickets(context.selection)`. The zod schemas validate the untrusted response; a TypeScript assertion does not validate JSON. A validation error fails the stream without retries. `z.looseObject` keeps every provider field for the raw destination. A second account passes its own `config` to `createHelpdeskClient`.

## Pages and checkpoint metadata

`paginate` yields the complete `{ items, next, metadata? }` returned by `fetchPage`, including empty and terminal pages. Read rows from `page.items`. `initial` and `next` support offset, string-token, and compound-object continuations, compared by their JSON serialization (a `bigint` continuation is rejected); `next: undefined` ends pagination. At runtime, an omitted or `null` continuation also ends pagination. Repeated continuations, including a return to `initial`, and a result that is not a page object with an `items` array fail the stream before the invalid page reaches the reader.

`next` controls the next request. `metadata` carries provider details such as a candidate checkpoint, replacement sync token, or page identity. The helper preserves metadata without interpreting or persisting it. With `cursorState`, explicitly map a safe, complete checkpoint from the page into `SourceChunk.state`; the executor commits it after the rows are saved. Empty pages can carry meaningful progress through the same path. See the complete [provider cursor example](/api-sync/incremental-syncs/#provider-cursors-and-compound-state).

A page cursor can be temporary, tied to one snapshot, or expire before the next run. Only persist it with `cursorState` when the provider guarantees it is valid for later executions. Otherwise page through a timestamp window and commit progress after that whole window succeeds.

For a sync-token API, a nonterminal page can retain the input sync token and save its next-page position in metadata. Its terminal page has no `next`, but can carry a replacement sync token. Metadata and pagination therefore have independent types: `paginate<TItem, TCursor, TMetadata>`. Protocol-specific token recovery remains the client's responsibility. A rejected token usually arrives as an unsuccessful response: catch the `HttpError` from `context.fetch`, check its `status` and `body`, and return a reset page instead of throwing.

## Bound work and separate accounts

Yield pages as they arrive; do not collect a large source into one array. Source page size controls response memory; `batchSize` controls loading and is not a hard limit on a yielded chunk. See [Loading and batching](/api-sync/loading/).

Use stable stream IDs for independently resumable accounts or resources, for example `helpdesk.account-42.tickets`. The stream ID owns the checkpoint. If several accounts share a destination table, include account identity in the record key too; a provider-local ticket ID alone may collide.

## Parent records and child collections

For a document that needs a root object and its children, assemble one complete root in the reader:

1. Fetch a page of roots, such as tickets.
2. For each ticket, fetch every required comments page through `paginate` or `context.attempt`.
3. Attach the comments to the ticket and yield that object with `rawRows`, or map the assembled object into typed columns.

The default loader writes the assembled row. There is no automatic nested loader or parent/child registration. If a required child request fails, let the reader fail before yielding that root; do not publish a partial object as complete. Bound the assembled object size and report any provider-imposed truncation.

For separately queried children, load a `ticket_comments` table with its own stream, stable comment IDs, and a `ticket_id` column. A child stream can discover its own roots when the provider only exposes parent-scoped endpoints. It must not assume another stream has already loaded the parents: pipeline execution does not order dependencies. Choose the row model alongside [stored shape](/api-sync/destinations/#root-objects-and-related-tables).

:::caution[Child changes need a discovery path]
If editing or deleting a comment does not update the ticket's timestamp, an incremental ticket scan may never revisit it. Use a child change feed or an application-defined reconciliation scan. Handle [deleted records](/api-sync/destinations/#handle-deleted-records) explicitly.
:::

## Use an SDK when it helps

<details>
<summary>Wrap a provider SDK or reusable client</summary>

Use a provider SDK when it handles signing, authentication, or protocol details the integration needs. Call it inside `context.attempt`, forward cancellation where supported, and disable the SDK's own retries. Errors with a network code or a timeout are retried as they are; rethrow an SDK error that carries an HTTP status as `await HttpError.fromResponse(new Response(null, { status, headers }))` so it is classified like a response.

Pass `SourceContext` to reusable clients; it carries `fetch`, `attempt`, and `signal`, without checkpoint types.

</details>

## Related pages

- [Incremental syncs](/api-sync/incremental-syncs/): choose the durable resume boundary.
- [Scheduling and recovery](/api-sync/operations/#retries-and-provider-errors): retry policies and provider error classification.
- [Test a source](/api-sync/testing/): check pagination and failure behavior with fixtures.
