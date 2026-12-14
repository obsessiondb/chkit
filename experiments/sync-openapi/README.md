# Sync HTTP client experiment

Use [hand.ts](hand.ts) for a few routes. For a maintained OpenAPI spec, [operation.ts](operation.ts) gives typed calls and generated URL encoding while keeping new provider fields. Both feed the same [issues reader](issues.ts).

```ts
export const list = (cursor?: string) =>
  Sync.requestEffect('issues.list', { replay: 'safe' }, getIssues({ cursor }))
```

Pass `issues(list)` to the pipeline. [getIssues](wire.ts) calls Effect HTTP and reads JSON. [checked](provider.ts) accepts an effect of **unknown**, maps failures to redacted provider errors, and uses `Schema.is` to check the items, string IDs and optional nullable cursor. It returns the same object, rejects a top-level error, and leaves nested values alone. The reader stops on null or absence, follows empty pages, rejects cycles before emitting the offending page and sends `rawRows(items, item => item.id)` to a ChKit raw table. This is a full scan with an in-memory set of cursors.

The generated alternative changes the call, keeping the same guard and reader.

```ts
const client = Effect.map(HttpClient.HttpClient, http =>
  Api.make(HttpClient.mapRequest(http, HttpClientRequest.prependUrl(base))))

export const list = (cursor?: string) =>
  Sync.requestEffect('issues.list', { replay: 'safe' },
    checked(Effect.flatMap(client, api => api.listIssues({ params: { cursor } }))))
```

The effect is lazy. Each attempt constructs the generated client against the supplied service. The generated URLs are relative, so supply the trusted origin explicitly. Never capture an unbound transport or run a separate retry loop.

## Reproduce

Base commit `8d71e5804d9a687c9f998e287e221bdbc50afe7b` (PR 913). Tested with Linux, libseccomp.so.2, Python 3, Bash, Node 24.22.1, Bun 1.4.4, TypeScript 5.9.3 and Effect 4.2.1. From repository root, install dependencies separately from verification. The isolated generator has its own lockfile.

```sh
env -i HOME="$HOME" PATH="$PATH" bun --no-env-file install --ignore-scripts --frozen-lockfile
cd experiments/sync-openapi
(cd codegen && env -i HOME="$HOME" PATH="$PATH" bun --no-env-file install --ignore-scripts --frozen-lockfile)
bash verify.sh
```

The synthetic run needs only checked-in sources and installed dependencies. It regenerates both clients into ignored `generated/`, checks strict types and lint, tests breaking regeneration, compiles generated ES modules, loads them in Node and runs 40 Bun tests. [offline.py](offline.py) strips the environment to PATH and HOME and denies socket creation, connections and io_uring for the process tree. Bun auto-install and dotenv are disabled during tests. Only synthetic fetch and memory destinations are used. No CLI, Turbo, Docker, remote tests or database are involved.

For the additional seven probes use a local copy of [Attio's public JSON spec](https://api.attio.com/openapi/api), linked by [Attio's OpenAPI docs](https://docs.attio.com/rest-api/endpoint-reference/openapi). The sole download below retrieves documentation separately from verification. No provider operations are invoked.

```sh
curl -fsS https://api.attio.com/openapi/api -o /tmp/attio.json
bash verify.sh /tmp/attio.json
```

The script checks SHA-256 `0d39525ec7ade39ac0f1b8140233d01a5c181e7ac46718c35be6e1122e79f1df` (1,183,718 bytes, OpenAPI 3.1.0, info.version 2.0.0) before generation. A changed public document requires fresh review or the matching local snapshot. No vendor spec or generated output belongs in Git.

## Results

Physical lines including imports and blanks for the three synthetic operations. Each solution includes 49 handwritten lines shared by the reader and guard. Hand and type imports also include 21 lines in wire.ts. The operation module column includes all three policy declarations. Totals exclude test code, the 70-line temporary adapter and developer tooling.

| Approach | Operation module | Total handwritten | Generated TS lines | Generated runtime JS bytes |
| --- | ---: | ---: | ---: | ---: |
| [Hand](hand.ts) | 11 | 81 | 0 | 0 |
| [Generated types via import type](typed.ts) | 12 | 82 | 242 | 0 |
| [Generated operation with minimal guard](operation.ts) | 20 | 69 | 242 | 5,318 |
| [Schema client with manual status](schema.ts) | 20 | 69 | 254 | 6,986 |

JS sizes are unbundled TypeScript output before minification, excluding Effect. The [Effect generator](https://effect.website/docs/v4/api/openapi-generator/OpenApiGenerator) and platform-node are isolated development dependencies. Both formats emit executable code importing Effect. Type imports erase the module from the consumer but leave URL construction to the author. The official generator already supports the injected client, so no second fetch stack is needed. Keep codegen optional and outside the Sync runtime. No runtime spec parser or provider-wide replay setting is needed.

- **Regeneration.** Changing required `limit` from integer to string breaks all three generated call sites at compile time. Handwritten code is independent of the spec. A fractional limit still went over the wire with the schema client. It uses `bodyJsonUnsafe` and does not validate the payload against the generated schema. Validate business constraints separately.
- **Wire.** All four preserve reserved cursor characters, encode a slash inside a path segment, reject dot segments before fetch, and send the same JSON on replay. The bare type-only client accepts a numeric ID despite the string type. Keep the immediate unknown boundary. Losslessness here means preserving the parsed JSON tree, with normal JS number semantics and no byte-level guarantee.
- **Public spec.** Both full generations compiled and loaded. Each emitted 171 naming-collision warnings. No operation IDs were provided. Schema symbols sharing a path get numeric suffixes. Both clients expose exactly the 108 expected method/path keys across 57 paths. The two POSTs in [the subset](attio/probe.ts) query and create records. Both formats generated without warnings there.

| Attio scope | Schema TS lines / bytes | Type-only TS lines / bytes |
| --- | ---: | ---: |
| Full | 4,869 / 1,872,483 | 3,376 / 610,826 |
| Query and create | 278 / 118,806 | 260 / 36,203 |

The schema client kept open record fields, accepted synthetic invalid UUID and URI strings, stripped a new field on a closed text attribute and failed the entire page on a future attribute variant. Both the hand and generated minimal guards retained both additions, required `data[].id.record_id`, and rejected error envelopes. Use a typed domain failure for a closed variant when downstream logic needs exhaustive interpretation. Raw ingestion only needs navigation and identity. A strict union would make new attributes stop unrelated rows.

## Sync boundary

**Real on the pin** — Sync.request, bound fetch, queue, retry budget, cancellation, defineStream, runIngestion, memory journal and destination. The pinned fetch buffers a clone before giving the original response to the program. Read the original body within the attempt and return data. This experiment provides no streaming or peak-memory guarantee.

**Provisional** — [test/adapter.ts](test/adapter.ts) models requestEffect with an attempt scope and bound FetchHttpClient. It filters non-2xx by default, cancels unread bodies, records status and Retry-After before decoding, and carries other services through. It models typed failures and a redacted fallback, with a test-only cast for nested TypeScript Exclude types. It does not model every transport failure, defect or finalizer policy. Publish errors on this pin still widen to unknown. No production runtime change is included.

**What to ship** — Keep default status filtering. Use manual status when a client needs its own typed HTTP errors. A valid declared 429 carries the response, but decoding a malformed one fails with a bare SchemaError. The observed 1,000 ms delay survives mapping in both cases. The classifier infers the mapped error and receives the HTTP facts. Only override it for known provider semantics such as throttling inside a 200. Keep replay explicit per operation. Read-only query POST retried, charge and record creation did not. Interruption stops both in-flight fetch and cooldown. Never expose raw generated errors in diagnostics since they may retain requests, responses and payloads.
