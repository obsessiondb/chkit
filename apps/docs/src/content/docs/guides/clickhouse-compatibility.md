---
title: ClickHouse compatibility
description: Which ClickHouse versions and engines chkit supports, and which features are version-gated.
---

The chkit team develops and tests against [ObsessionDB](/obsessiondb/overview/) (managed ClickHouse with `SharedMergeTree`) and open-source ClickHouse.

## Supported versions

Use **ClickHouse 24.x or newer**, whether self-hosted, ClickHouse Cloud, or ObsessionDB. chkit uses SQL DDL and the HTTP interface. The team does not test older versions; they may reject generated DDL.

The full test suite runs on open-source ClickHouse **26.8** (LTS) for every change. The tests whose result depends on the server, such as the `SharedMergeTree`/`Shared*` engine families, also run against ObsessionDB after each merge and nightly. Before each stable release, they also run on ClickHouse **26.3**, the previous LTS, and on the newest stable version.

## Version-gated features

[Kafka engine tables](/schema/kafka/) support creation, pull, and schema drift,
validated on self-hosted ClickHouse 25.3, 26.3 and 26.8. Existing queue changes require
explicit replacement; generic Kafka column/settings ALTERs are not generated.
The server must provide the Kafka engine and broker connectivity.

[Distributed tables](/schema/dsl-reference/#distributed-tables) support creation,
column ALTERs, pull, and schema drift, validated on open-source ClickHouse 26.3 and 26.8, and
on a 2-shard ReplicatedMergeTree cluster on 25.3. ObsessionDB has no shards, so the
[ObsessionDB plugin](/obsessiondb/engine-rewriting/#distributed-tables) rejects
Distributed tables when targeting it.

chkit renders `PARTITION BY`, `PRIMARY KEY`, and `ORDER BY` only for engines that
accept them: the `MergeTree` family (including `Replicated*` and `Shared*`) and a few
others such as `EmbeddedRocksDB`, `KeeperMap`, and `S3`. Tables on `Memory`, `Null`,
`Log`, `Buffer`, `Merge`, `Distributed`, and similar engines get none, and setting a
key on them fails validation.

A few schema features depend on the ClickHouse version of your target:

| Feature | Requirement |
|---------|-------------|
| [Zero-downtime cutover (`chkit generate --cutover`)](/cli/generate/#zero-downtime-cutover) | Use **24.9+** on every replica, or **25.1+** for `Nested` columns or an explicit `flatten_nested` setting. If an older migration stopped at `ATTACH`, inspect the shadow table, mirror and snapshot before retrying. |
| Native `JSON` columns | Native JSON is production-ready on **25.3+**. For older targets, choose column types supported by the target server. See the [ClickHouse JSON reference](https://clickhouse.com/docs/reference/data-types/newjson). |
| [Refreshable materialized views](/schema/refreshable-views/) | Production-ready on **24.10+** (no flag). Experimental and flag-gated on 23.12–24.9. chkit targets 24.10+. |
| `set` data-skipping index | On **26+**, use `set(0)` for an unlimited set. See the [DSL reference](/schema/dsl-reference/). |
| `uniqueKey` | Renders `UNIQUE KEY` DDL, which is supported on ObsessionDB / ClickHouse Cloud engines but rejected by vanilla `MergeTree`. |
| [`dictionary()`](/schema/dsl-reference/#dictionary) | DDL dictionaries only, including [renames](/schema/dsl-reference/#dictionary-rename). Manage XML dictionaries and `SYSTEM RELOAD DICTIONARY` separately. |

If you target a single-node open-source ClickHouse, prefer the standard `MergeTree` engine family and avoid the Cloud/Shared-only features above.

## Related pages

- [Configuration overview](/configuration/overview/): connection and engine settings
- [Refreshable materialized views](/schema/refreshable-views/): version requirements in detail
- [Troubleshooting](/guides/troubleshooting/): common errors and fixes
