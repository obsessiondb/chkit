# Three small Sync readers

Offline experiment against `8d71e5804d9a687c9f998e287e221bdbc50afe7b`. Start with [small.ts](small.ts) and its shared [issues.ts](issues.ts) contract. The three alternative pipelines use the same IDs and run separately.

## Read one window

```ts
const stream = Sync.defineStream({
  ...issues,
  read: ({ selection, emit }) => Sync.forEachPage(
    (cursor) => Sync.getJson(issueUrl(selection, cursor), IssuePage),
    ({ items }) => emit(rawRows(items, (item) => item.id)),
  ),
})

export const small = Sync.definePipeline({ id: 'demo', streams: [stream] })
```

**Select.** The stream sets a destination, batch size and timestamp window. The synthetic endpoint accepts fixed `from` and `to` bounds on every GET and a continuation on subsequent pages. The provider must honor that window.

**Read.** The integration defines the wire contract. The decoder checks the page, string IDs and optional nullable cursor. A rest record keeps extra item fields in `raw`. The loop validates progress before handing off each page. Empty pages can continue, an empty string is a cursor, and missing or null ends the sequence. The seen set costs one entry per distinct continuation. Use a chunk budget for a source that keeps inventing cursors.

**Publish.** Emit rows without state. Sync batches whole chunks, so a page may exceed the batch threshold. Finishing the selection supplies the watermark. Publication evidence precedes the checkpoint append. A failed later page leaves earlier inserts possible and the old watermark intact. A rerun begins at that watermark. Identical batches deduplicate in the memory fixture. Changed data or expired tokens can produce duplicates on a real sink.

**Grow.** In [typed.ts](typed.ts), replace the first callback with `(cursor) => listIssues(selection, cursor)`. [client.ts](client.ts) owns HTTP and decoding. [posts.ts](posts.ts) also validates the object and JSON bodies. Each method decides replay. A query may repeat. A purchase must never repeat automatically, even on a transient failure. Disable SDK retries and redirect following. A later invocation can still buy again, so keep purchases outside a replayable sync unless the provider enforces idempotency. Share functions directly. Add a Layer only for shared dependencies with a lifecycle, and obtain the HTTP service inside each attempt.

## What this measures

| Alternative | Customer code beyond issues.ts | Total handwritten | Generated |
| --- | ---: | ---: | ---: |
| [Legacy generator](legacy.ts) with built-in paginate | 21 | 44 | 0 |
| JSON GET | 11 | 34 | 0 |
| Typed GET including client.ts | 22 | 45 | 0 |

Counts include imports and the same 23 lines of window, URL and schema code. The two POST methods and their contracts add 25 lines separately. Count nonblank lines with `grep -cve '^[[:space:]]*$' test/sync-small-readers/*.ts`. All three use Effect Schema to keep validation comparable. The existing generator needs a cursor annotation. Both new loops infer cursor, page and item. The raw table accepts general rows, so the decoder owns the ID guarantee.

**Real on the pin.** Legacy APIs, native stream and Layer authors, request queue, retry scheduler, executor, loader, memory adapters and Effect HTTP are real. The pin types native emission failures as `unknown`. Assertions about typed errors apply to operations before emission.

**Assumed.** [test/adapter.ts](test/adapter.ts) models the default redacted request failure and a subset of requestEffect through the pinned request callback. It supplies scoped fetch HTTP with status filtering before decode. Manual status lets clients model non-2xx responses. A mapped failure retains observed status and Retry-After for classification. The bridge assumes one HTTP call per attempt. It does not implement a production fiber bridge, mapError, typed publication or general diagnostic redaction.

**Recommendation.** Ship an array overload delegating to ordinary definePipeline and a sequential page helper. Keep the Layer callback for shared services. Try the safe-GET shorthand for replayable endpoints only. Use explicit operations for anything paid, custom statuses or typed recovery. Omit provider-wide replay switches, mandatory services and a pagination configuration language. [test/proposed.ts](test/proposed.ts) contains these experimental additions. Without the array overload, import ordinary `definePipeline` alongside native `Sync.defineStream`.

## Reproduce

Run from the repository root on Linux with Bun 1.4.4 and unprivileged user and network namespaces. Installation needs package registry access on a cold cache. The check requires Effect 4.2.1 and fails closed if it cannot isolate networking.

```sh
env -i PATH="$PATH" HOME="$HOME" bun --no-env-file install --frozen-lockfile --ignore-scripts
bash test/sync-small-readers/check.sh
```

The check runs TypeScript, Biome and only the two fixture suites in a fresh network namespace. [Reader tests](test/readers.test.ts) exercise all three alternatives, including blocked publication, resume, malformed data, cycles, 429 and cancellation. [Client tests](test/client.test.ts) cover inference, POST policy, typed errors, manual status mapping, attempt scope and shared Layer lifetime. No ClickHouse, CLI suite or live provider is involved.
