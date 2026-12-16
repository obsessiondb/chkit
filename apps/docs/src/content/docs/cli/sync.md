---
title: "chkit sync"
description: "Run, inspect, diagnose, or repair streams with chkit Sync (beta)."
sidebar:
  order: 11
---

Runs TypeScript sync streams and inspects or repairs their ClickHouse journal history.

This command belongs to [chkit Sync (beta)](/sync/). See the [Sync CLI overview](/sync/cli/) for the template installation and first-run workflow.

## Synopsis

```sh
chkit sync run [flags]
chkit sync list [flags]
chkit sync status [flags]
chkit sync doctor [flags]
chkit sync repair [flags]
```

`chkit sync <subcommand>` is equivalent to `chkit plugin sync <subcommand>`.

See the [upgrade guide](/plugins/sync/#upgrade-from-the-ingest-plugin) for the deprecated command aliases and how to migrate scheduled runs.

## Flags

### Selection (all subcommands)

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--tag <tag>` | string[] | — | Exact tag every selected stream must carry. Repeat for AND matching |
| `--partition <key>` | string[] | — | Exact partition key in the selected streams. Repeat to select multiple keys |

### Namespace selection (`run`, `status`, `doctor`, and `repair`)

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--backfill <id>` | string | — | Select an isolated backfill checkpoint namespace |

### `run` only

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--from <timestamp>` | string | — | Backfill lower bound. Requires `--backfill` |
| `--to <timestamp>` | string | — | Backfill upper bound. Requires `--backfill` |
| `--retries <count>` | string | Plugin option | Non-negative decimal integer (digits only). Overrides `retry.retries` for this run; see the [retry policy](/plugins/sync/#retry-policy) for defaults, valid values, and provider-directed waits |
| `--max-duration <seconds>` | string | `3600` | Execution budget, at most `2147483` seconds (about 24.8 days). Overrides the plugin's `maxDurationSeconds` option |

### `repair` only

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--apply <fingerprint>` | string | — | Materialize the exact reviewed plan. Stop writers first and select exactly one namespace |

See the [shared CLI flags](/cli/overview/#global-flags) for `--config`, `--json`, and other global options.

## Behavior

### Prerequisites

Register the Sync plugin in `plugins`. The modules loaded from `entry` or `schema` globs must export at least one `definePipeline(...)` value. Without an exported pipeline, every subcommand fails with exit code 2.

`run`, `status`, `doctor`, and `repair` require a direct `clickhouse` connection in the config. Host-provided executors, including the ObsessionDB workbench executor, are rejected. `list` needs no ClickHouse connection.

Create and apply destination schema migrations before ingestion. The journal uses ordinary ClickHouse CREATE, SELECT, and INSERT operations. Overlapping runs record independent histories, and valid legacy journal evidence remains readable.

### Stream selection

Without `--tag`, a subcommand selects every stream in the loaded graph. Each `--tag` narrows the selection: a stream is selected only when it carries every requested tag. Every stream carries its declared pipeline and stream tags plus the derived tags `pipeline:<id>` and `stream:<id>`. Declared tags cannot start with `stream:` or `pipeline:`, so `--tag stream:<id>` always selects exactly that stream.

A `--tag` filter that matches no stream fails with exit code 2 before any work runs.

`run` and `list` discover partition keys for the streams chosen by `--tag`. Dynamic discovery may need credentials and network access even for `list`. With `--partition`, each requested key must be present on at least one selected stream. Repeated `--partition` flags select any of those keys, and a key can select work in several streams. An explicit partition selection excludes unpartitioned streams. A partitioned stream with an empty discovery result has no work to run.

With `status`, `doctor`, or `repair`, select one partitioned stream and pass `--partition` to address its exact journal namespace directly. This works for retired keys and when discovery is unavailable. Without `--partition`, these commands inspect the current discovery result and the selected unpartitioned streams. If inventory discovery fails, `status`, `doctor` and repair previews still report other streams, include `discoveryErrors` in JSON and exit with code 1. `repair --apply` stops before writing if discovery fails.

### `run`

Executes the selected streams from validated checkpoints in the ingestion journal (`_chkit_ingestion_journal` by default). Each run records its starting checkpoint and local event sequence. Progress advances after writes succeed; a later run resumes from a selected valid checkpoint.

The run ends when every selected stream finishes, the execution budget is exhausted, or the process receives `SIGINT` or `SIGTERM`. A budget-exhausted or interrupted run keeps committed progress and exits with code 1. Each stream reports one outcome: `succeeded`, `failed`, `budget_exhausted`, or `cancelled`. The summary prints each distinct error once, with the streams it affected, so a missing credential shared by six streams appears as one message. `--json` keeps the error on every stream.

A partitioned stream reports one outcome per selected key. A failure in one partition allows its siblings to continue. With no explicit partition filter, an error discovering or validating a dynamic inventory is reported on its stream and other selected streams can continue. The run exits with code 1 when any selected work is incomplete.

Overlapping processes write independent run-scoped identities. A stale valid read can replay work without colliding with another run's event sequence. Snapshot validation diagnoses malformed tails and retains valid acknowledged progress. Destination delivery remains at-least-once. See [Scheduling and recovery](/api-sync/operations/).

### Backfills

`--backfill <id>` isolates progress from the scheduled checkpoint. For an unpartitioned stream, `<stream id>#backfill:<id>` is the namespace. A partition backfill namespace incorporates the stream, key, and backfill ID. Resume a partition backfill with its original bounds and use the ID alone to inspect it. All keys in one stream share the bounds for a backfill ID. Use a new ID to run a different range, and run one writer when initializing a new backfill ID. Backfill IDs must start with a letter or digit and contain only letters, digits, `_`, `.`, and `-`. A partition backfill ID has a maximum length of 128 characters.

`--from` and `--to` set explicit bounds for `timestampWindow` streams and take precedence over the backfill's watermark. The bundled `fullSync()` and `cursorState()` strategies do not interpret them. Custom provider strategies may honor or reject date bounds; see the source's documentation. Passing `--from` or `--to` without `--backfill` fails with exit code 2.

### `list`

Prints each selected stream with its destination table, effective tags, and selected partition keys. `list --json` also reports each key's scheduled namespace ID. Without `--partition`, a failed dynamic inventory adds an `error` to that stream, preserves the other results and exits with code 1. With an explicit selector, discovery must succeed before Sync can match the requested keys. A discovery outage exits with code 1. Invalid keys and selectors exit with code 2.

### `status`

Prints the committed checkpoint of each selected namespace. Omitting `--backfill` shows scheduled progress. Namespaces that have never committed progress show `(no checkpoint)`.

`status` only reads, so any user that can `SELECT` the journal table can run it, including a `readonly` user. It does not create the journal: when the journal table (or the database) does not exist, every selected stream shows `v0 (no checkpoint)`, since nothing has run yet. Its checkpoint read validates the complete namespace snapshot and selects valid progress. A `readonly = 1` user cannot change settings, so its read omits `select_sequential_consistency` and may show a slightly stale checkpoint on a replicated journal; `run` always reads with it.

### `doctor`

Reads one complete source-table snapshot and validates the selected namespaces' run histories. Reports the selected checkpoint, run count, evidence counts, and malformed tails. Valid overlapping runs are healthy. The journal inspection is read-only and does not execute the stream reader.

`doctor` and `repair` stream the snapshot, so memory grows with the selected namespaces' histories. On large journals they sort evidence through the system temporary directory, which needs free space about the size of the journal table.

### `repair`

Without `--apply`, prints a read-only recovery plan for each selected namespace with its fingerprint, selected valid checkpoint, evidence counts, and activation instructions. Materializing a plan requires exactly one selected namespace and the fingerprint from its preview. Use `--tag stream:<id> --partition <key>` to select one partition. Stop all writers using the journal table before previewing and applying recovery. Any source-table change invalidates the fingerprint and requires a new review.

Applied repair verifies a full archive and a separate replacement journal. The replacement retains the selected namespace's valid facts and copies other targets and namespaces unchanged. The original journal remains intact. A failed verification leaves the active configuration unchanged. Missing source evidence requires restoration before repair.

Keep writers stopped after materialization. Configure `sync({ journalTable: '<replacementTable>' })` with the returned table, then restart them. `--apply` creates the reviewed artifacts; activation remains this explicit configuration change. Uncertain destination writes may be replayed and duplicated.

## Examples

**Run everything on an hourly schedule:**

```sh
chkit sync run --tag schedule:1h
```

**Run a single stream:**

```sh
chkit sync run --tag stream:helpdesk.tickets
```

**Run two partitions of one stream:**

```sh
chkit sync run --tag stream:mail.messages --partition mailbox-a --partition mailbox-b
```

**Backfill January without moving the scheduled checkpoint:**

```sh
chkit sync run --backfill jan --from 2026-01-01 --to 2026-02-01
```

**Cap a CI run at ten minutes:**

```sh
chkit sync run --tag pipeline:helpdesk --max-duration 600
```

**Inspect progress or diagnose a backfill:**

```sh
chkit sync status --tag pipeline:helpdesk --json
chkit sync doctor --tag stream:helpdesk.tickets --backfill jan --json
```

**Preview and materialize reviewed recovery:**

```sh
chkit sync repair --tag stream:helpdesk.tickets --json
# Stop all journal writers, review the output, and use the printed fingerprint.
chkit sync repair --tag stream:helpdesk.tickets --apply <fingerprint>
# Keep writers stopped; configure sync({ journalTable: '<replacementTable>' }).
```

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Success. For `run`, every selected namespace succeeded. For `doctor`, every selected history is healthy. A repair preview completed or the reviewed replacement was materialized |
| 1 | Error, including an unknown flag or missing flag value, an unhealthy `doctor` report, or a `run` with any namespace that did not succeed |
| 2 | Configuration error. Examples include an invalid pipeline, a missing definition module, no exported pipeline, no matching stream or requested partition, an invalid flag value, or a missing direct connection |

## JSON output

Errors before the command runs use the CLI envelope with `command: "sync"`, `schemaVersion: 1`, `ok: false`, and an `error` object containing `code` and `message`. When invoked as `chkit ingest`, that envelope still uses `command: "ingest"`. Unknown subcommands use `unknown_subcommand`. Unknown flags and missing flag values use `usage`. An unregistered plugin uses `plugin_not_configured`. The forwarded `chkit plugin sync ...` form uses a string error for subcommand and flag errors. Use `chkit sync <command> --help` for command-specific flags. Forwarded `chkit plugin ... --help` shows generic plugin help.

**`run`:**

```json
{
  "command": "run",
  "runId": "3f0c9a7e-2b1d-4c55-9e0a-6d8b1f2a4c11",
  "cutoff": "2026-09-24T10:00:00.000Z",
  "ok": true,
  "streams": [
    {
      "streamId": "helpdesk.tickets",
      "pipelineId": "helpdesk",
      "namespaceId": "helpdesk.tickets",
      "outcome": "succeeded",
      "rows": 1240,
      "batches": 3,
      "chunks": 13,
      "checkpointVersion": 42
    }
  ]
}
```

A failed stream or partition sets `outcome` to `failed` and includes an `error` message. The top-level `ok` is then `false`. For partitioned streams, `run`, `status`, `doctor`, and `repair` emit one `streams` entry per selected namespace, with a `partitionKey` and `namespaceId` identifying that partition's history.

**`list`:**

```json
{
  "ok": true,
  "command": "list",
  "streams": [
    {
      "streamId": "helpdesk.tickets",
      "pipelineId": "helpdesk",
      "destination": "crm.tickets",
      "strategy": "chkit.timestamp_window@1",
      "tags": ["schedule:1h", "pipeline:helpdesk", "stream:helpdesk.tickets"]
    }
  ]
}
```

Each partitioned `list` entry includes `partitions`, an array of `{ "key": "mailbox-a", "namespaceId": "@partition:v1:…" }` objects for the current selection.

**`status`:**

```json
{
  "ok": true,
  "command": "status",
  "targetId": "clickhouse.example.com:8443/crm",
  "streams": [
    {
      "streamId": "helpdesk.tickets",
      "pipelineId": "helpdesk",
      "destination": "crm.tickets",
      "strategy": "chkit.timestamp_window@1",
      "tags": ["schedule:1h", "pipeline:helpdesk", "stream:helpdesk.tickets"],
      "checkpointVersion": 42,
      "checkpoint": {
        "strategy": "chkit.timestamp_window",
        "version": 1,
        "state": { "watermark": "2026-09-24T09:00:00.000Z" }
      }
    }
  ]
}
```

**Error:**

```json
{
  "ok": false,
  "command": "run",
  "error": "No stream matches every requested tag: --tag schedule:15m. Nothing was executed."
}
```

**`repair` preview:**

```json
{
  "ok": true,
  "command": "repair",
  "targetId": "clickhouse.example.com:8443/crm",
  "streams": [
    {
      "streamId": "helpdesk.tickets",
      "pipelineId": "helpdesk",
      "destination": "crm.tickets",
      "strategy": "chkit.timestamp_window@1",
      "tags": ["schedule:1h", "pipeline:helpdesk", "stream:helpdesk.tickets"],
      "applied": false,
      "activated": false,
      "plan": {
        "namespaceId": "helpdesk.tickets",
        "sourceTable": "_chkit_ingestion_journal",
        "fingerprint": "19e549d09d1d64d8c899b998fbf50e8b984046e0757b3452d4fd98a9b8f36ba7",
        "healthy": false,
        "repairable": true,
        "problems": ["Malformed trailing evidence in run sync-42"],
        "evidenceRows": 12,
        "selectedEvidenceRows": 8,
        "retainedFacts": 10,
        "runs": 2,
        "checkpoint": {
          "version": 1,
          "headSeq": 4,
          "lastSuccessSeq": 4,
          "checkpointId": "sync-41:3",
          "successId": "sync-41:4",
          "envelope": {
            "strategy": "chkit.timestamp_window",
            "version": 1,
            "state": { "watermark": "2026-09-24T09:00:00.000Z" }
          }
        },
        "archiveTable": "_chkit_ingestion_journal_archive_19e549d09d1d64d8c899b998",
        "replacementTable": "_chkit_ingestion_journal_repair_19e549d09d1d64d8c899b998",
        "activation": "Stop all ingestion writers, materialize the reviewed repair, then configure the returned journal table before restarting them.",
        "replayWarning": "The next run resumes from the selected valid checkpoint. Uncertain destination writes may be loaded again (at least once)."
      }
    }
  ]
}
```

Materialized output sets `applied` to `true`, keeps `activated` at `false`, and adds a unique copy ID to the archive and replacement names. Its `activation` field names the exact `journalTable` configuration to adopt. `doctor` uses the same plan fields under each stream's `report`; its top-level `ok` is `false` when any selected history has diagnostic problems.

## Related commands

- [Sync plugin reference](/plugins/sync/) — plugin setup, options, and stream definitions
- [Sync quickstart](/api-sync/quickstart/) — define a first stream and run it
- [Scheduling and recovery](/api-sync/operations/) — tags, retries, budgets, and backfills
- [`chkit check`](/cli/check/) — verifies that stream destinations carry the ingestion metadata columns
