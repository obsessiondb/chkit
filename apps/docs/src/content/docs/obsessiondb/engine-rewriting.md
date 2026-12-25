---
title: Engine Rewriting
description: How one set of schema files with Shared engines works against both ObsessionDB and regular ClickHouse.
sidebar:
  order: 3
---

ObsessionDB uses `Shared` engine variants — `SharedMergeTree`, `SharedReplacingMergeTree`, `SharedAggregatingMergeTree` — to deliver managed replication without operator intervention. These engines do not exist in regular ClickHouse, so DDL that names them fails on a local Docker ClickHouse or self-hosted staging.

chkit writes standard engine names to migrations and snapshots. ObsessionDB substitutes the `Shared` variant on the server.

The plugin adjusts `storage_policy` when [`generate`](/cli/generate/) or [`snapshot rebuild`](/cli/snapshot/) loads the schema. [`migrate`](/cli/migrate/) applies committed SQL as written.

## Auto-detection

The plugin keeps `storage_policy` when the host in `clickhouse.url` is `obsessiondb.com`, `obsession.numia-dev.com` or a subdomain of either. Otherwise it strips the setting.

## CLI flag overrides

In the TypeScript CLI, two flags override auto-detection for a single run of `generate` or `snapshot rebuild`:

- `--force-shared-engines` — keep `storage_policy` even when the URL is not recognized as ObsessionDB, for example an ObsessionDB service behind a custom domain, or a self-hosted server that defines the policy the schema names.
- `--no-shared-engines` — strip `storage_policy` even when targeting ObsessionDB.

If both are passed, `--force-shared-engines` wins.

```sh
# Strip storage_policy even when targeting ObsessionDB
chkit generate --no-shared-engines

# Keep it for an ObsessionDB service behind a custom domain
chkit generate --force-shared-engines
chkit snapshot rebuild --force-shared-engines
```

Use the same flag on every `generate` and `snapshot rebuild` for that target. Switching to stripping leaves existing policies in place. Switching to keeping them can plan `MODIFY SETTING storage_policy`. The flags have no effect on SQL already generated.

Only recognized ObsessionDB hosts get the `'s3'` default and the restriction on policy changes. Forcing a self-hosted target to keep `storage_policy` allows its own policies.

## What gets rewritten

| Schema | Generated DDL (every target) |
|---|---|
| `engine: 'SharedMergeTree'` | `ENGINE = MergeTree()` |
| `engine: 'SharedReplacingMergeTree(ts)'` | `ENGINE = ReplacingMergeTree(ts)` |
| `engine: 'SharedAggregatingMergeTree'` | `ENGINE = AggregatingMergeTree()` |
| `engine: 'MergeTree'` | `ENGINE = MergeTree()` |

| Table setting | Regular ClickHouse | ObsessionDB |
|---|---|---|
| `storage_policy` not declared | — | `'s3'` (ObsessionDB sets it on every `Shared` table) |
| `storage_policy` (any value) | stripped | kept; a change is rejected by `generate` |
| Any other setting | kept | kept |

## Distributed tables

ObsessionDB runs one shared-storage service with no shards: every replica reads the same data, so a [Distributed table](/schema/dsl-reference/#distributed-tables) has nothing to route to, and ObsessionDB users have no grant for the `Distributed` engine. When the target is ObsessionDB (the same detection as above, including `--force-shared-engines`), the plugin rejects every Distributed table in the schema:

- `chkit generate` and `chkit snapshot rebuild` fail before writing a migration.
- `chkit check` fails with the `obsessiondb_distributed_unsupported` finding.

```
Table analytics.events uses the Distributed engine, which ObsessionDB does not support: ObsessionDB has no shards, so every replica already reads the same shared storage. Remove the Distributed table from the schema and query or insert into its local table directly.
```

Against regular ClickHouse the plugin leaves Distributed tables alone.

## Related

- [Getting Started with ObsessionDB](/obsessiondb/getting-started/) — connect a project to an ObsessionDB service.
- [`chkit drift`](/cli/drift/#engine-normalization) — compare managed engines.
- [Schema Overview](/schema/overview/) — where engines are declared in the DSL.
