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

**Check the fields the reader uses.** `Sync.json` validates plain JSON without transforming it. Use matching encoded and decoded types. Extra fields remain available in `raw`. Check provider error envelopes even on HTTP 200. A mismatch raises `JsonShapeError` with the operation's `label`. Use [`Sync.requestEffect`](#native-requests) for transforms.

**Read one page at a time.** `Sync.forEachPage` starts with `undefined`, passes every page to the second callback and waits for it before requesting another. Empty pages can continue. A missing or null `next` ends the read. An empty string is a cursor. Sync checks for repeated cursors before delivering a page and fails with `PaginationError` on a cycle. Here each page, even an empty one, uses one chunk.

**Plan the first run.** Scheduled windows end at the run cutoff. Choose a recent `start` so the first run finishes below `budget.maxChunks`. Load older history first with bounded [backfills](/api-sync/operations/#backfill-source-data). Backfills use separate checkpoints and leave the scheduled watermark unchanged.

**Keep cursors local to the window.** `emit` submits rows for batching. The window’s end time becomes the next watermark. If a page fails or the budget runs out, earlier inserts can remain. The next run starts at the previous watermark (or `start` on the first run) and reads up to a new cutoff. If the backlog exceeds the budget, raise the limit enough to finish the window. See [incremental syncs](/api-sync/incremental-syncs/#timestamp-windows).

### Grow into provider methods

Choose a stable, non-secret dotted label such as `issues.list` (up to 64 characters). Keep URLs and cursors out of labels. Choose `replay: 'safe'` only when repeating the operation is harmless. Use `replay: 'never'` to forbid automatic retries, including for paid GETs. A later run can still repeat the operation. Keep paid or mutating calls out of replayable windows unless the provider enforces idempotency.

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

- `emit(rows, { state, id })` submits rows for batching with optional state and a [stable ID](/api-sync/loading/#batch-identity).
- `checkpoint(state)` flushes pending rows and waits for publication and journal confirmation. Each call counts against the chunk budget, even without rows.
- Emit sequentially, for example `yield* Stream.runForEach(pages, (page) => emit(page.rows))`. Supply plain data, including arrays, `Date`, `Map` and bigint values. Use enumerable string fields and string, number or bigint map keys. Convert class instances, accessors and custom `toJSON` values before emitting.
- `Sync.cursorState` decodes committed state and encodes candidates with the supplied Schema. Its encoded representation must be JSON-compatible. Keep the strategy ID, version, and encoded shape stable when moving an existing reader to Effect.
- `emit`, `checkpoint` and `commit` fail with `PublicationError` only before submission. Check `operation` and `reason` (`concurrent`, `invalid_options`, `invalid_id`, `invalid_state`, `invalid_rows` or `too_many_rows`) to correct local input. The executor owns loader retries and journal confirmation. Sink or journal failure, cancellation and exhausted budgets stop the reader independently of its typed error handlers.
- To read ClickHouse, pass an existing core query to `Sync.query(definition, params)` and provide `Sync.QueryClient` with `Effect.provideService`. It uses the client's connection pool and the fiber's cancellation signal. Provider retry policy and cooldowns do not apply to ClickHouse queries.

Keep Effect cleanup within five seconds. A cleanup failure or timeout at normal completion fails the stream before the final flush. On interruption, unwinding and cleanup share the same grace period. Resources may stay in use until the reader exits.

Use `checkpoint` for finer recovery. For higher throughput, attach state to `emit` or use the strategy's completion state.

### Native requests

All native requests use the [operation's replay policy](#grow-into-provider-methods) and respect [provider cooldowns](/api-sync/operations/#provider-quotas-and-pacing). Keep pagination, publication and checkpoints outside each request. `Sync.json` rejects invalid labels and replay policies when you construct the operation. `Sync.requestEffect` records `request` for paths, URLs or invalid labels.

`Sync.requestEffect(label, options, program)` provides an attempt-local `HttpClient` and `Scope`. Construct generated clients inside the program. Use the supplied client for one send per attempt. Redirects, nested scheduling and second sends are rejected. Disable SDK retries. Global fetch, a separately provided transport or a client built earlier can bypass these guarantees.

- By default the client rejects non-2xx before body decoding. Unhandled `HttpClientError` becomes a redacted `RequestError`. Other typed failures, including schema errors, stay in the program's error channel.
- Set `status: 'manual'` to decode modeled errors or handle a missing record. The client sees 4xx and 5xx and retains its own error types. Returning success accepts the result. Fail the effect to apply retry policy.
- Apply the [retry policy](/api-sync/operations/#retries-and-provider-errors) to failed requests. A network interruption while reading the body is transient. Invalid JSON and schema errors are permanent. For provider quotas, use `classify: (error, facts) => isQuota(error) ? { kind: 'rate_limited' } : facts.classification`. An explicit `retryAfterMs`, including zero, overrides `Retry-After` here.
- Decode before returning and bound page sizes. The transport timeout is 30 seconds. Cleanup that ignores cancellation can [hold a request slot](/api-sync/loading/#concurrency-and-buffering).

For Promise SDKs, use `Sync.request(label, { replay, mapError }, async (signal, fetch) => ...)`. Omit `mapError` for `RequestError`. Use the bound fetch once per attempt. Set `status: 'manual'` to handle unsuccessful responses. For a single request, use `Sync.fetch(url, init, { replay })`.

The legacy Promise `classify(cause)` option replaces both mapping and classification and retains raw responses. Multiple sequential sends require `replay: 'safe'` outside a quota group. Otherwise the callback sees redirects and `Sync.fetch` rejects them.

Keep secrets out of custom errors and logs. The journal reports the HTTP status and effective quota delay. Legacy `HttpError` retains response text in process.

## Partitioned readers

Use `Sync.definePartitionedStream` for a bounded set of accounts that share a destination and need separate checkpoints. Each mailbox in this example resumes from its own offset and returns immutable pages with stable batch IDs.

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

Keep batch order, insert boundaries and the choice of bare or named emit stable during replay. Include the source revision in the row for bare emit or in the ID for named emit, even when payloads repeat. A successful run starts a fresh identity cycle, so trailing rows without a checkpoint can be written again.

### Configure partitions

- `partitions.keys` also accepts `(signal: AbortSignal) => readonly Key[] | Promise<readonly Key[]>`. Dynamic discovery runs once per selected stream for run and list. Use an inventory or configuration source and honor the signal. Provider data requests belong in the reader so they share [request limits](/api-sync/operations/#provider-quotas-and-pacing).
- `maxKeys` is required and ranges from 1 to 10,000. A key is a stable non-secret alias, from 1 to 128 ASCII letters, digits, underscores, dots, colons or hyphens, starting with a letter or digit. Keep each alias byte-for-byte stable across runs. Changing its case or spelling opens a new checkpoint namespace. Discovery rejects duplicates and aliases that differ only by case. Canonicalize provider mailbox identifiers using the provider's own equivalence rules before mapping them to aliases. Keep credentials and email addresses out of aliases.
- `maxStreams` limits active readers across the pipeline. `budget.maxChunks` and `budget.maxChunkRows` apply per key. Other keys can continue after a failure unless [staged publication](/api-sync/loading/#recovery-and-cleanup) blocks the destination.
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

Use `context.fetch` for [retries and HTTP errors](/api-sync/operations/#retries-and-provider-errors). Requests abort on cancellation or after 30 seconds. Inside `paginate({ context, fetchPage })`, make nested requests sequentially.

Build the provider client inside `read` so schema commands can import the module without source credentials. Keep authentication, pagination and response parsing in the client.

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

`paginate` yields `{ items, next, metadata? }`, including empty and terminal pages. Read rows from `page.items`. Use offsets, strings or JSON-compatible objects for `initial` and `next`. Omit `next` or return `undefined` or `null` to stop. Repeating a cursor fails the stream.

To persist progress, map a safe checkpoint from `metadata` to `SourceChunk.state`, even on an empty page. See the [provider cursor example](/api-sync/incremental-syncs/#provider-cursors-and-compound-state).

A page cursor can be temporary, tied to one snapshot, or expire before the next run. Only persist it with `cursorState` when the provider guarantees it is valid for later executions. Otherwise page through a timestamp window and commit progress after that whole window succeeds.

Use `paginate<TItem, TCursor, TMetadata>` to keep page cursors separate from sync tokens. Replace the input token on the terminal page. For an expired token, inspect `HttpError.status` and `body` and follow the provider's reset procedure.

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
