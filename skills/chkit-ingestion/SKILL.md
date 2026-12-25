---
name: chkit-ingestion
description: Author or improve API ingestion sources and registry integrations with @chkit/plugin-sync. Use for provider-specific sync, pagination, durable checkpoints, recovery, raw destinations, and loader choices; excludes generated insert helpers from plugin-codegen.
---

# chkit ingestion authoring

Implement a recoverable source reader with finite runs. Inspect the installed plugin version, config, and existing streams; preserve the user's choices.

## Decide before coding

Establish auth, response shape, pagination, record IDs, change filters/cursors, deletes, volume, and freshness needs from code and provider docs. Ask for missing facts that affect implementation. Verify provider capabilities.

Default to separate raw resources with stable source and parent IDs. Preserve provider objects and transform them in ClickHouse. Map before loading or embed related records when requested.

Choose the strongest appropriate sync mechanism the provider actually supports: a change feed or sync token, reliable modification windows, or full reads with safe replay. A simple full read is appropriate when the API lacks reliable change selection and its cost is acceptable, as well as for small catalogs or explicitly requested prototypes. Use the default loader unless another publication contract is needed. Explain consequential choices and coverage limits.

Use one pipeline per account or installation and independent streams per resource or collection. Each child stream discovers its own parents. Resource types sharing a raw table need a discriminator.

Bind the supplied configuration to readers and incremental strategies. Keep setup-time table definitions separate. Prefer built-in pagination and checkpoints. Add custom state only when the provider's recovery requirements call for it.

For generator readers, map `page.items` to rows and safe metadata to chunk `state` with `cursorState`. A page's `next` controls pagination. See [pages and checkpoint metadata](https://chkit.obsessiondb.com/api-sync/readers/#pages-and-checkpoint-metadata).

## Clients, failures, and retries

1. Keep modules importable without credentials for schema commands. Validate settings and credentials inside the reader when building the provider client.
2. Keep authentication, pagination, response parsing and provider error mapping in the client. For generator readers, validate raw records with `z.looseObject` and checkpoints with strict schemas.
3. Use `context.fetch` for HTTP and `context.attempt` for SDK calls. Disable SDK retries. Return expected provider states as values. Map quota responses with `HttpError.withStatus(response, 429, { retryAfterMs })` inside the [request attempt](https://chkit.obsessiondb.com/api-sync/operations/#retry-boundaries). Inside `paginate`, the page already owns the attempt.
4. For [Effect readers](https://chkit.obsessiondb.com/api-sync/readers/#effect-readers), declare replay safety per operation.

## Registry quality bar

Before creating or changing an official integration, read [Stable sync design and verification](references/stable-sync.md). Verify provider behavior against its documentation and document bootstrap, freshness and recovery limits.

## Read only the relevant docs

Use local `apps/docs/src/content/docs/api-sync/` or these URLs. Match the installed version; inspect exported types if docs are unavailable.

- [Quickstart](https://chkit.obsessiondb.com/api-sync/quickstart.md): complete config and first sync.
- [Readers](https://chkit.obsessiondb.com/api-sync/readers.md): fetching, auth, pagination, SDKs.
- [Destinations](https://chkit.obsessiondb.com/api-sync/destinations.md): raw or shaped rows, relationships, current state/history, tombstones.
- [Incremental syncs](https://chkit.obsessiondb.com/api-sync/incremental-syncs.md): full, timestamp, cursor, custom strategies.
- [Loading](https://chkit.obsessiondb.com/api-sync/loading.md): batching and custom loader contracts.
- [Operations](https://chkit.obsessiondb.com/api-sync/operations.md): retries, scheduling, backfills, limits.
- [Testing](https://chkit.obsessiondb.com/api-sync/testing.md): offline failure and replay checks.

## Preserve these contracts

- TypeScript and direct ClickHouse config are required. Preserve existing schema discovery: add the provider entry to `schema` paths, or re-export its schema and active pipelines from the project `entry`. Migrations create destinations.
- Stream IDs own checkpoints: keep them stable and account-scoped. Pipelines group streams without dependency ordering.
- Honor cancellation and yield bounded chunks.
- Support historical bounds or state explicitly that a full-sync reader ignores them and does not provide date-range backfills. When supported, enforce both bounds and freeze unfinished selections across restarts. Persist complete validated resume state; the executor commits it after writes.
- Separate the completed watermark from unfinished traversal state. Newest-first pages cannot alone advance a completed timestamp watermark; documented fixed-window timestamp frontiers or scoped page positions can still resume unfinished reads. Preserve timestamp precision and equal-timestamp coverage.
- Choose overlap from indexing/arrival behavior, volume, and requested freshness. Use reliable child update filters independently of parent update times. For child changes without parent updates, reread parents within the chosen lookback; document that changes on older parents are excluded. Use broader rereads, retained parents, or reconciliation only when broader coverage is required.
- Custom tables need `ingestionColumns`. Custom loaders must preserve write identity and acknowledge publication before returning receipts; choose the policy below.
- Delivery is at-least-once: choose reconciliation keys/versioning. Leave explicit chunk `id` unset for mutable observations. A stable page, cursor, or window label is insufficient: explicit data-bearing IDs require replay-immutable content. State-only markers can flush progress.
- Fetch deletion signals explicitly and retain raw cancellation/tombstone payloads. Full sync does not reconcile missing IDs; never infer deletions from partial or inaccessible scans. Each raw resource stream completes independently. If an embedded document model is explicitly required, finish its required children before publishing it as complete, or retain durable pending work with explicit completion semantics.
- Use an external scheduler and run one process per project/target, including backfills.

## Choose a loader deliberately

- Use `simpleLoader` by default. For mutable data or deletions choose a replacing table or another update strategy.
- Offer `stagedLoader` for immutable observations with stable keys. An entity key discards later updates. Include a revision to retain changes.
- Check the [publication requirements and recovery procedure](https://chkit.obsessiondb.com/api-sync/loading/#supported-publication-scope) before staging. Require one pinned server and one writer process. Explain the extra DDL, storage and scans. Stop old publishers and their server queries before restarting. Never delete scratch tables by prefix while writers are active.

## Deliver and verify

For official apps follow [registry authoring](https://chkit.obsessiondb.com/api-sync/registry-authoring/#add-an-app-to-the-official-documentation) for metadata, the provider logo and integration guide. Follow the [release instructions](references/stable-sync.md#keep-one-release-draft-per-integration) for the draft and any separate package changes.

Deliver definitions, config and run/query commands. Inspect exports with `chkit sync list`, generate and review migrations, then run `chkit check` after applying them to an authorized development target. Test recovery with `runIngestion` and memory adapters. Use disposable local databases for staged-loader tests. Report verified behavior and limitations.
