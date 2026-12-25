# Stable registry syncs

Apply this contract when authoring or improving registry providers. Select mechanisms from official provider documentation and observed response shapes; do not invent change filters or durable cursors. Preserve explicit user constraints. A provider limitation calls for safe replay and an honest coverage statement.

## Establish the source contract

For each resource, record the account/query scope, stable record identity, bootstrap coverage, filter timestamp meaning, ordering, boundary inclusivity, pagination guarantees, cursor lifetime, and retention. Check whether edits, deletions, and child-only changes update the selected timestamp. Determine whether pages are snapshots, live mutable lists, or a change feed. Verify filter/token incompatibilities and provider caps on child collections.

Choose the strongest appropriate mechanism, independently for each resource:

| Provider contract | Selection and durable progress |
| --- | --- |
| Change feed or sync token | Bootstrap completely, retain the input token throughout pagination, and promote a terminal replacement token only after all corresponding writes |
| Reliable modification filter | Fixed upper cutoff and overlapping lower bound; checkpoint a fully consumed window or independently complete bounded interval |
| Creation-time filter | Use for proven immutable events or parent discovery; distinguish discovery progress from freshness and choose an explicit revisit window for delayed children or later edits |
| Full mutable listing | Use `fullSync()` with ordinary pagination and journaled execution completion; replay an interrupted stream from the beginning when offsets are mutable. Add finer progress only when the collection's cost and provider contract justify it |

Match manifest strategy labels to the selection a reader performs. A reader using `cursorState()` can still perform a full scan. Explain when provider limits or volume justify that choice. Empty full reads need no extra completion marker.

Prefer the coarsest checkpoint that fits the budget. For example, save the next parent-page cursor after loading all children of the current page. Retain finer positions only if replay would prevent progress.

In a chkit checkout, compare providers in `registry/<provider>/` with a similar contract, such as Calendar for terminal sync tokens or Meet for parent-page replay. Verify assumptions against the new provider.

## Keep progress recoverable

- Bind stream IDs and saved state to stable non-secret source, account, and query identities. Check authenticated identity when the provider exposes it; otherwise require new stream/destination identities when switching accounts. Credentials themselves must not become checkpoint scope. Validate saved types, bounds, parent positions, and scope before reuse. Version custom strategies and document migrations.
- Separate completed coverage from unfinished work. Persist fixed window bounds and enough scoped position to resume or replay the unfinished unit; fine-grained child positions are optional. Recomputing a cutoff must not move an unfinished selection. Preserve exact provider timestamp precision and handle equal timestamps without skipping records.
- Emit complete candidate state only for work covered by the corresponding writes. Include required token or watermark changes on empty terminal pages.
- Persist page tokens only when the provider supports resuming. Keep the original input and a recovery path for expiring tokens. Restart mutable offset lists from zero for the unfinished unit. Freezing the selection does not freeze the source data.
- On an expired token, replay the same scoped collection from its committed input or rebuild a baseline as the provider requires. Bound protocol resets across the unfinished selection, not just one process: retain reset debt or detect repeated recovery without useful durable progress. Repeated rejection/stalled recovery fails visibly. Keep existing raw observations during baseline recovery. Absence from a rebuilt baseline is not automatically deletion.
- Treat explicit backfills as separate checkpoint namespaces. Honor both bounds for historical selection. Reject unsupported bounds when the reader can enforce that contract, or document that a simple full-sync reader ignores bounds and provides no date-range backfill. Retain the original unfinished bounds for supported backfills, reject incompatible reuse of a backfill ID, and prevent interval watermarks from regressing. A bundled helper ignoring `range` does not establish historical-range coverage.

## Preserve raw data and delayed children

Preserve complete provider objects, including sparse cancellation payloads, and retain the keys needed to join resources. Child streams must be independently selectable.

Validate complete resource coverage rather than accepting endpoint defaults. A capped list with no continuation may require the provider's complete export endpoint; a default incomplete-only or current-user filter requires verified status/ownership partitions. Retrieve complete same-resource detail when a list deliberately omits fields, without assembling unrelated resource records. Reads must remain read-only: explicitly disable retrieval side effects such as an inbox endpoint's default mark-as-read behavior. Preserve native nested fields and links; binary downloads and extra metadata resources require their own scope decision.

Use a child's reliable update filter for its own incremental window. A parent timestamp does not imply child freshness unless the provider guarantees that child changes advance it. When broader coverage is needed, revisit all eligible parents with ordinary pagination/fullSync, or retain delayed-artifact work. When the user chooses bounded recent coverage, rediscover parents in that lookback and clearly exclude later changes on older parents. Choose overlap and any reconciliation cadence from provider retention, delay, volume, and freshness requirements; do not add historical reconciliation or retained queues solely to maximize theoretical coverage.

Embed children only for an explicit document model or an inseparable bounded provider object. In that model, a child failure must not publish an incomplete document as complete: finish required children or retain durable pending work and explicit completion semantics. Delayed recordings/transcripts may use repeated parent discovery within an explicit lookback instead of a retained-parent catalog.

Bound pending queues and in-memory work; fail visibly rather than silently dropping entries. Pending work that expires before collection is a coverage gap. Distinguish unavailable, forbidden, not-found, and still-processing outcomes using provider evidence. Diagnostics are not a retry queue unless the reader actually executes them.

Mutable row chunks should normally omit explicit chunk IDs so changed observations remain eligible for publication. Stable page numbers, offsets, cursor strings, and interval labels can suppress changed replay content. Explicit data-bearing IDs require immutable, repeatable content; state-only progress markers may use logical boundary IDs. Stable row IDs handle repeated observations, separately from batch deduplication.

Raw destinations retain latest observed records unless a stronger current-state protocol exists. Consume explicit deletion signals when supported. Do not infer deletion from partial, failed, inaccessible, or expired scans. Removing unseen records requires a separately designed completed-generation reconciliation.

When recording retrieval availability, keep its observation separate from successful resource content. A later permission failure or not-found response must not replace previously collected content with null; an actual successful empty response can replace the same resource snapshot. Distinguish operational availability keys from native resource identities in schemas and documentation.

## Bound execution and prove recovery

Use executor request/retry/cancellation authority with finite request timeouts. Validate repeated or malformed continuations and absent required terminal tokens. Classify provider-specific rate limits, permanent permission failures, and recoverable protocol resets correctly. Bound chunk sizes and expensive runs; ensure a run budget can reach a useful checkpoint, or partition the selection rather than perpetually replaying an oversized bootstrap.

Use [portable fixtures](https://chkit.obsessiondb.com/api-sync/testing/#cases-to-cover-for-a-real-source) with `runIngestion` and memory adapters. Interrupt a run, resume from serialized state and verify coverage under the original bounds. Simulate losing an acknowledgement after rows land to check replay and checkpoint timing.

Install modular templates at a custom path and test independent selection with non-default settings. Check credential-free discovery, schema generation, type checking and fixture execution.

Mark distributed fixture files with `role: "test"`, include their dependencies, and keep them free of repository-only imports and live credentials. For new packaging or destination changes, verify installed consumers and real ClickHouse JSON/replay behavior in an authorized isolated target; memory adapters do not establish merge or deduplication-window behavior.

Before delivery, align manifest labels, README, and integration guide with implemented coverage, bootstrap, normal sync, resumption, reconciliation, deletion semantics, account changes, backfill support, and tuning. Document row/state identity changes and report the evidence and remaining API limits.

## Keep one release draft per integration

Follow the [official release workflow](https://chkit.obsessiondb.com/api-sync/registry-authoring/#provider-layout-in-the-chkit-repository). Preserve published versions and consolidate changes and identity migrations in the unmerged draft. Release shared package behavior separately.
