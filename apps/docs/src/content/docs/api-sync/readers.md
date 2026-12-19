---
title: Readers and pagination
description: Fetch bounded pages, then add child collections and provider-specific behavior as needed.
---

A Sync reader fetches provider data and submits bounded chunks shaped for its destination table. Declare an Effect reader with `Sync.defineStream` or an async generator with `defineStream`.

## Effect readers

A pipeline shares request limits across its streams. This stream reads one page of issues per request into a raw table. `replay: 'safe'` allows retries on transient failures. The watermark advances only after the last page arrives and Sync confirms publication of the whole window.

Start with the [Sync quickstart](/api-sync/quickstart/) configuration and install the optional peer with `bun add effect@^4.2.1`. Use this entry module with a provider that honors an inclusive `from` and exclusive `to` on every request.

```ts
import { rawRows, rawTable, timestampWindow } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Schema } from 'effect'
import { HttpClientRequest as Request } from 'effect/http'

export const issues = rawTable({ database: 'default', name: 'issues' })
const base = 'https://tracker.example'
const Page = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String })),
  next: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(Schema.Never),
})

const stream = Sync.defineStream({
  id: 'tracker.issues',
  destination: issues,
  budget: { maxChunks: 10_000 },
  incremental: timestampWindow({ start: new Date('2026-01-01T00:00:00Z') }),
  read: ({ selection: { from, to }, emit }) => Sync.forEachPage(
    cursor => Sync.json('issues.list', { replay: 'safe', schema: Page },
      Request.get(base + '/issues', {
        urlParams: { from: from.toISOString(), to: to.toISOString(), cursor },
      })),
    ({ items }) => emit(rawRows(items, issue => issue.id)),
  ),
})

export const tracker = Sync.definePipeline({ id: 'tracker', streams: [stream] })
```

**Check the fields the reader uses.** `Sync.json` checks the parsed value with `Schema.is` and returns it unchanged. This schema requires string IDs, checks the continuation and rejects the provider's `error` envelope even on HTTP 200. Extra fields survive in `raw`, including nested values. Normal JavaScript JSON number precision applies. Use a schema for plain JSON with matching encoded and decoded types. The guard runs no transforms. `Schema.Class`, `Schema.Date` and `Schema.URL` expect instances that parsed JSON cannot supply. A mismatch fails once with `JsonShapeError`. A handler can use `error.label` to identify the operation. The journal shows the declared path and stops before dynamic keys. Use [`Sync.requestEffect`](#native-requests) for transforms.

**Read one page at a time.** `Sync.forEachPage` starts with `undefined`, passes every page to the second callback and waits for it before requesting another. Empty pages can continue. A missing or null `next` ends the read. An empty string is a cursor. Sync checks for repeated cursors before delivering a page and fails with `PaginationError` on a cycle. Here each page, even an empty one, uses one chunk.

**Plan the first run.** Scheduled windows end at the run cutoff. Choose a recent `start` so the first run finishes below `budget.maxChunks`. Load older history first with bounded [backfills](/api-sync/operations/#backfill-source-data). Backfills use separate checkpoints and leave the scheduled watermark unchanged.

**Keep cursors local to the window.** `emit` submits rows for batching. The window’s end time becomes the next watermark. If a page fails or the budget runs out, earlier inserts can remain. The next run starts at the previous watermark (or `start` on the first run) and reads up to a new cutoff. If the backlog exceeds the budget, raise the limit enough to finish the window. See [incremental syncs](/api-sync/incremental-syncs/#timestamp-windows).

### Grow into provider methods

Keep replay policy with each operation. Use a stable, non-secret dotted name such as `issues.list` (up to 64 characters). Never use a URL or a cursor as the label. Choose `'safe'` only when repeating the operation is harmless. A read-only POST can be safe. Set `replay: 'never'` to forbid automatic retries for paid or mutating operations, including paid GETs. Sync checks HTTP status before parsing, so a 429 with a valid-looking body still goes through the retry policy and honors `Retry-After`. A later run can invoke the operation again. Keep paid or mutating calls out of replayable windows unless the provider enforces idempotency.

For a provider that accepts the same window and returns the same page shape through a read-only query, add this function to the module and replace the first callback with `cursor => queryIssues(from, to, cursor)`. Validate user-supplied parameters before sending them.

```ts
import { Effect } from 'effect'
import { HttpBody } from 'effect/http'

function queryIssues(from: Date, to: Date, cursor?: string) {
  const payload = { from: from.toISOString(), to: to.toISOString(), cursor }
  return Effect.flatMap(HttpBody.json(payload), body =>
    Sync.json('issues.query', { replay: 'safe', schema: Page },
      Request.post(base + '/objects/issues/records/query', { body })))
}
```

### Use a generated operation

For a provider with OpenAPI, keep a local spec containing just the operations and references the integration needs. Save the [example spec](/examples/issues.json) as `issues.json` beside the entry module. Generate an Effect client there at development time using versions that match the installed Effect peer. The `httpclient-type-only` format emits callable operations without schema decoding.

```sh
bun add -d @effect/openapi-generator@4.2.1 @effect/platform-node@4.2.1
bunx openapigen -s issues.json -f httpclient-type-only > api.ts
```

This alternative assumes a GET operation named `listIssues` with string query parameters `from`, `to` and optional `cursor`. Add this function and use `cursor => listIssues(from, to, cursor)` as the first callback.

```ts
import { Effect } from 'effect'
import { HttpClient } from 'effect/http'
import * as Api from './api.js'

function listIssues(from: Date, to: Date, cursor?: string) {
  const params = {
    from: from.toISOString(), to: to.toISOString(),
    ...(cursor === undefined ? {} : { cursor }),
  }
  return Sync.json('issues.list', { replay: 'safe', schema: Page },
    Effect.flatMap(HttpClient.HttpClient, http => {
      const api = Api.make(HttpClient.mapRequest(http, Request.prependUrl(base)))
      return api.listIssues({ params })
    }))
}
```

Construct the client inside the operation so each attempt gets the bound HTTP service. Return parsed JSON from the Effect. The guard treats the generated result as `unknown`. A client that already projected the response may have dropped fields. `Sync.json` reports non-2xx responses as `RequestError`, so use [`Sync.requestEffect`](#native-requests) with `status: 'manual'` for the client's modeled errors. Share ordinary functions across readers. Use a [Layer](#shared-effect-services) when readers share a managed resource.

### Publication and checkpoints

These batching rules apply to `Sync.defineStream`. [Partitioned readers](#partitioned-readers) wait for each write before continuing.

- `emit(rows, { state, id })` submits rows and an optional candidate state. It waits for the consumer to pull again. Normal batching and read-ahead apply. Supply a stable `id` only for an interval whose replay denotes the same logical write.
- `checkpoint(state)` flushes pending rows and waits for covering sink evidence and a confirmed journal append. When there are no pending rows, it submits a zero-row checkpoint fact behind earlier batches. Journal or sink failure and run cancellation interrupt the waiting reader. Checkpoint calls count toward the source chunk budget.
- Emit sequentially in each reader. Sync checks the size and snapshots native rows before submission. Use plain data, including objects, arrays, standard `Date` and `Map` values, and bigints. Object fields use own enumerable string keys, and map keys use strings, numbers, or bigints. Convert class instances, accessors, and custom `toJSON` serializers to their stored values before emitting. Sync rejects a chunk that still contains one of these values. For an Effect `Stream` of bounded pages, use `yield* Stream.runForEach(pages, (page) => emit(page.rows))`. Concurrent emissions into one reader are rejected.
- `Sync.cursorState` decodes committed state and encodes candidates with the supplied Schema. Its encoded representation must be JSON-compatible. Keep the strategy ID, version, and encoded shape stable when moving an existing reader to Effect.
- `emit`, `checkpoint` and `commit` fail with `PublicationError` only before submission. Check `operation` and `reason` (`concurrent`, `invalid_options`, `invalid_id`, `invalid_state`, `invalid_rows` or `too_many_rows`) to correct local input. The executor owns loader retries and journal confirmation. Sink or journal failure, cancellation and exhausted budgets stop the reader independently of its typed error handlers.
- To read ClickHouse, pass an existing core query to `Sync.query(definition, params)` and provide `Sync.QueryClient` with `Effect.provideService`. It uses the client's connection pool and the fiber's cancellation signal. Provider retry policy and cooldowns do not apply to ClickHouse queries.

A native reader closes its Effect scope on exit. At normal EOF, scope cleanup must finish within five seconds before Sync flushes the final buffered batch and records success. Cleanup failure or timeout fails the stream. On interruption the reader body unwinds before its enclosing scope releases resources. Body unwind and scope release share one five-second grace. A timeout preserves the original failure, cancellation or budget outcome. If the body is still unwinding at the end of the grace, its scope stays open until it exits.

Using a checkpoint on every page trades batching throughput for finer recovery. To keep normal batching, attach a candidate to `emit` or use the stream strategy's completion state. If an emitted interval needs an ID and a durable barrier, keep the same interval ID and account for the extra zero-row fact when switching reader styles.

### Native requests

All native requests use the [operation's replay policy](#grow-into-provider-methods) and respect [provider cooldowns](/api-sync/operations/#provider-quotas-and-pacing). Keep pagination, publication and checkpoints outside each request. `Sync.json` rejects invalid labels and replay policies when you construct the operation. `Sync.requestEffect` records `request` for paths, URLs or invalid labels.

`Sync.requestEffect(label, options, program)` provides an attempt-local `HttpClient` and `Scope`. Construct generated clients inside the program. Use the supplied client for one send per attempt. Redirects, nested scheduling and second sends are rejected. Disable SDK retries. Global fetch, a separately provided transport or a client built earlier can bypass these guarantees.

- By default the client rejects non-2xx before body decoding. Unhandled `HttpClientError` becomes a redacted `RequestError`. Other typed failures, including schema errors, stay in the program's error channel.
- Set `status: 'manual'` to decode modeled errors or handle a missing record. The client sees 4xx and 5xx and retains its own error types. Returning success accepts the result. Fail the effect to apply retry policy.
- Sync observes status and `Retry-After` before decoding. On failure, 429 applies a cooldown when specified, 408, 425 and 5xx are transient, and other statuses including 2xx decode failures do not retry by default. Before headers, Sync classifies the original transport error before mapping. Known network resets and timeouts are transient. Unrecognized failures stop the request by default. A disconnect or timeout while reading a 2xx body is transient. Invalid JSON or a schema mismatch after a complete read is permanent. To remap a provider quota, supply `classify: (error, facts) => isQuota(error) ? { kind: 'rate_limited' } : facts.classification`. A rate limit uses the observed `Retry-After` unless you supply `retryAfterMs`, including zero. Defects and interruptions bypass classification.
- Decode before returning. The permit covers body consumption and scope cleanup. Sync does not clone this response. JSON and text decoders still buffer a full body, so bound page sizes. The transport timeout is 30 seconds. On cancellation the reader has five seconds to unwind before Sync warns. Unfinished cleanup or transport can keep the permit and reader resources occupied beyond that grace.

For Promise SDKs use `Sync.request(label, { replay, mapError }, async (signal, fetch) => ...)`. Sync classifies before calling `mapError(cause)`. Omit it for `RequestError`. The bound fetch rejects unsuccessful statuses unless `status: 'manual'` is set. The existing `classify(cause)` option replaces mapping and classification together and retains raw responses. `Sync.fetch(url, init, { replay })` checks status for a single call. The default and mapped Promise forms allow one bound fetch per attempt. A legacy callback with explicit `classify` may send sequential requests only with `replay: 'safe'` outside a quota group. For `'never'` or a quota group, the bound fetch allows one send and exposes redirects to that callback. `Sync.fetch` rejects redirects in those cases. These Promise transports buffer responses so callers can read them after the permit is released.

New request diagnostics omit URLs, headers and bodies. Keep custom errors and logging free of secrets. Explicit Promise classifiers control their own diagnostics, and legacy `HttpError` retains response text in process. Even with `status: 'manual'`, a reader can catch the mapped domain error, but Sync reports the HTTP status in place of the domain message for an unhandled typed failure. The journal retains the HTTP status and records the effective quota delay, including a classifier override. Sync hides request URLs and provider fields in unhandled Effect HTTP client and Schema errors, including defects from `Effect.orDie` during reads or cleanup. Without an HTTP status, default and mapped Promise failures report the failure class and the static dotted operation name if valid. Programmer defects can surface their own messages, so keep them free of sensitive data.

## Partitioned readers

Use `Sync.definePartitionedStream` for a bounded set of accounts that share a destination and need separate checkpoints. This provider returns immutable pages with stable batch IDs. Each mailbox resumes from its own offset. `Sync.json` checks the page and preserves extra message fields in `raw`.

```ts
import { rawRows, rawTable } from '@chkit/plugin-sync'
import { Sync } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'
import { HttpClientRequest as Request } from 'effect/http'

export const messages = rawTable({ database: 'default', name: 'messages' })
const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Page = Schema.Struct({
  batchId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  messages: Schema.Array(Schema.Struct({ id: Schema.String })),
  nextOffset: Offset,
  hasMore: Schema.Boolean,
  error: Schema.optionalKey(Schema.Never),
})

export const mail = Sync.definePipeline({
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
      schema: Schema.Struct({ offset: Offset }),
    }),
    read: ({ partitionKey, state, emit, checkpoint }) => Effect.gen(function* () {
      let offset = state?.offset ?? 0
      while (true) {
        const page = yield* Sync.json('messages.list', { replay: 'safe', schema: Page },
          Request.get(`https://mail.example/mailboxes/${partitionKey}/messages`, {
            urlParams: { offset: String(offset) },
          }))
        const rows = rawRows(page.messages, message => `${partitionKey}:${message.id}`)
        if (!rows.length && !page.hasMore && page.nextOffset === offset) return
        if (page.nextOffset <= offset) return yield* Effect.fail(new Error('Offset did not advance'))

        if (rows.length) yield* emit(rows, { id: page.batchId })
        yield* checkpoint({ offset: page.nextOffset })
        if (!page.hasMore) return
        offset = page.nextOffset
      }
    }),
  })],
})
```

### Write and checkpoint each partition

Call publications sequentially. Both `emit(rows)` and `emit(rows, { id })` wait for sink confirmation and a durable journal acknowledgement, even below `batchSize`. They retain the last confirmed cursor and reject a `state` option. If the next provider call fails, the rows remain visible and the reader resumes at that cursor.

- `checkpoint(state)` waits for the journal even on an empty page. Repeating the same state records a receipt without advancing the version.
- `commit(rows, { id, state })` covers a batch and its cursor with one journal acknowledgement. Separate emit and checkpoint calls require two. For full sync, pass `state: undefined` to commit.
- An unconfirmed write stops progress. Once the reader uses emit or checkpoint, catching a rejected publication still fails the attempt.

Each emit, including `emit([])`, and its immediately following checkpoint cost one chunk together. Each standalone checkpoint and commit costs one chunk. Allow enough `maxChunks` to reach the cursor across multiple emits. At the limit Sync permits the paired checkpoint and blocks further scheduled provider requests and writes. `Sync.query` may still read data to compute the cursor. The limit leaves those reads and arbitrary side effects unbounded.

### Choose a replay identity

- **Bare emit** hashes the shaped rows. Preserve content, order and grouping on replay. Changes can duplicate rows.
- **Named emit** uses a stable, non-secret ID of 1 to 1,024 characters for an immutable batch. Use distinct IDs when identical rows represent different events. Reusing an ID for changed data can suppress the write.

IDs are scoped to the stream, partition, backfill, last successful run, advancing checkpoint and batch position. Preserve batch order and physical insert boundaries. At the same position, a named emit reuses the token of `commit(rows, { id, state: previous })` with the same ID. Switching between bare and named emits changes the token. A successful run starts a fresh replay identity, so trailing rows without a checkpoint can be written again.

A row key identifies an entity. A revision identifies a change. For snapshots A → B → A at one replay position after two lost insert replies, the final A can match the first token and leave B as the latest stored value. Include the true revision in the row for bare emit or in the ID for named emit. Neither approach guarantees exactly-once delivery.

### Configure partitions

- `partitions.keys` also accepts `(signal: AbortSignal) => readonly Key[] | Promise<readonly Key[]>`. Dynamic discovery runs once per selected stream for run and list. Use an inventory or configuration source and honor the signal. Provider data requests belong in the reader so they share [request limits](/api-sync/operations/#provider-quotas-and-pacing).
- `maxKeys` is required and ranges from 1 to 10,000. A key is a stable non-secret alias, from 1 to 128 ASCII letters, digits, underscores, dots, colons or hyphens, starting with a letter or digit. Keep each alias byte-for-byte stable across runs. Changing its case or spelling opens a new checkpoint namespace. Discovery rejects duplicates and aliases that differ only by case. Canonicalize provider mailbox identifiers using the provider's own equivalence rules before mapping them to aliases. Keep credentials and email addresses out of aliases.
- `maxStreams` limits active readers across the pipeline. `budget.maxChunks` and `budget.maxChunkRows` apply to each key. The dispatcher prefers keys with the oldest recorded attempt, including failed attempts, so a run that hits its deadline does not keep starting with the same successful keys. Key failures preserve committed progress and allow siblings to continue. A staged loader can fence publication to its whole destination while an earlier publication remains uncertain.
- Ordering and request limits apply within one execution. Schedule one writer per namespace. A process that loses an acknowledgement can replay from the last durable checkpoint. Destination deduplication depends on the configured loader and its retention window.

A partitioned definition uses a fresh logical stream ID when converting an existing compound checkpoint. Keep the old reader and its compound state in the sequential stream until a reviewed cutover with stopped writers and an explicit replay or state transfer. Sync rejects switching between partitioned and unpartitioned definitions when either history already exists for that logical ID, including failed runs and backfills. Independently named streams can keep their current IDs and checkpoint namespaces.

Use [partition selection and recovery](/cli/sync/#stream-selection) for operational commands and backfills.

### Shared Effect services

Use `Sync.definePipeline({ id, layer, streams })` to supply a typed Effect Layer to native readers. The `streams` callback receives `defineStream` and `definePartitionedStream` bound to that pipeline. For example, a `Layer.succeed(Sync.QueryClient, client)` supplies the client to all of its native readers. The pipeline acquires the layer on demand once per run. Reader scopes release their own resources first. A reader that keeps unwinding after the shutdown grace retains shared services until its scope closes.

Use `Sync.client` for a synchronous factory with a Zod 4 configuration schema. This full reader fetches one public GitHub repository. The layer accepts the schema input, so the caller can omit `owner`. The factory receives the parsed output with the default applied.

```ts
import { rawTable, type RawRow } from '@chkit/plugin-sync'
import { Sync, type EffectReadContext } from '@chkit/plugin-sync/effect'
import { Effect, Schema } from 'effect'
import { HttpClientRequest as Request } from 'effect/http'
import { z } from 'zod'

const githubConfigSchema = z.object({ owner: z.string().min(1).default('obsessiondb') })
const Repository = Schema.Struct({ id: Schema.Int })

function createGitHubClient({ owner }: z.output<typeof githubConfigSchema>) {
  return {
    repository: (name: string) => Sync.json('repos.get', { replay: 'safe', schema: Repository },
      Request.get(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`)),
  }
}

export const GitHub = Sync.client('github/Client', githubConfigSchema, createGitHubClient)
export const repositories = rawTable({ database: 'default', name: 'repositories' })

function read({ emit }: EffectReadContext<RawRow>) {
  return Effect.gen(function* () {
    const client = yield* GitHub
    const raw = yield* client.repository('chkit')
    yield* emit([{ id: String(raw.id), raw }])
  })
}

export const github = Sync.definePipeline({
  id: 'github',
  layer: GitHub.layer({}),
  streams: ({ defineStream }) => [defineStream({ id: 'github.repo', destination: repositories, read })],
})
```

`GitHub` is an Effect service. Give each service a unique key. For a single call use `yield* GitHub.use(client => client.repository('chkit'))`. Sync runs validation and construction on the first read, so schema discovery needs no credentials. Invalid input fails the layer with a `ZodError`. Keep secrets out of validation messages because Sync reports them.

If you publish TypeScript declarations, export the interfaces used by your client’s public methods so TypeScript can name them in reader signatures.

`EffectReadContext<RawRow>` defaults selection and state to `undefined`. For incremental reads, specify both types, for example `EffectReadContext<RawRow, TimestampRange, TimestampWindowState>`.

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
