---
title: "chkit generate"
description: "Diff schema definitions against the last snapshot and produce migration SQL."
sidebar:
  order: 3
---

Generate migration SQL and update the snapshot from your schema definitions.

## Synopsis

```
chkit generate [flags]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `-n`, `--name <name>` | string | — | Migration name (used in the filename) |
| `--migration-id <id>` | string | — | Escape hatch: override the default timestamp migration prefix |
| `--rename-table <mapping>` | string | — | Explicit table rename: `old_db.old_table=new_db.new_table` |
| `--rename-column <mapping>` | string | — | Explicit column rename: `db.table.old_column=new_column` |
| `--rename-dictionary <mapping>` | string | — | Explicit dictionary rename: `old_db.old_dict=new_db.new_dict` |
| `-t`, `--table <selector>` | string | — | Scope operations to matching tables |
| `--dryrun` | boolean | `false` | Print the plan without writing any files |
| `--empty` | boolean | `false` | Scaffold a blank manual migration without diffing the schema |
| `--cutover <mapping>` | string | — | Cut a structural change of a table over without downtime instead of dropping and recreating it: `db.table=key_column[,key_column]`. Repeatable |
| `--cutover-copy <mode>` | string | `migration` | Where a cutover copies the existing rows: `migration` (inside the migration) or `backfill` (with the [backfill plugin](/plugins/backfill/#cutover-copy)) |
| `--cutover-old <mode>` | string | `keep` | What happens to the pre-cutover table: `keep` (as `<table>_previous`) or `drop` |
| `--drop-retained <table>` | string | — | Drop a table that a `keep` cutover retained, e.g. `analytics.events_previous`. Repeatable |

Global flags documented on [CLI Overview](/cli/overview/#global-flags).

## Behavior

### Schema diff and plan

`generate` compares the schema with `metaDir/snapshot.json` and skips the migration file if there is no SQL to run. Editing only a TypeScript table's [initial SELECT](/schema/dsl-reference/#initial-load-from-a-select) updates the snapshot without loading more rows.

### Review TTL whitespace after upgrading

`generate` and `snapshot rebuild` stop before writing if a quoted value or identifier in a new TTL differs from a snapshot value only by collapsed whitespace. Run `chkit generate --dryrun --json` and check both TTLs in `ambiguous_ttl_whitespace` against `SHOW CREATE TABLE` on each target.

**Changing a TTL predicate can immediately expire different rows.** Keep the snapshot value only if it matches the intended rule. For repeated spaces, use ClickHouse escapes, in Python in a raw string such as `r"label = 'A\x20\x20B'"`, or [interpolate the value](/schema/dsl-reference/#interpolating-schema-sql-in-typescript) in TypeScript.

```ts
import { sql } from '@chkit/core'

const label = 'A  B'
const ttl = sql`ts + INTERVAL 1 DAY DELETE WHERE label = ${label}`.sql
```

This emits `'A\x20\x20B'`. Review the generated `MODIFY TTL` before applying it. Leave applied SQL files intact.

Check the preview for view replacements too. Review which rows the new query selects. Pause source writes during a materialized view replacement or account for inserts that miss the target.

### Constraints and dictionary sources after upgrading

If `generate` or `snapshot rebuild` reports ambiguous whitespace in a constraint, dictionary source or layout, it stops before writing files. Check `SHOW CREATE TABLE` or `SHOW CREATE DICTIONARY` on every target sharing the snapshot.

If every target already has the intended spacing, start the [snapshot repair](/plugins/pull/#repair-whitespace-after-an-older-pull) with the snapshot value in the schema. Confirm both previews show no changes in step 1. Encode the verified correction only in step 2.

Use [SQL interpolation](/schema/dsl-reference/#interpolating-schema-sql-in-typescript) with `.sql` or ClickHouse escapes to encode the value. If the database needs a change, review `chkit generate --dryrun` before generating a migration.

### Partition literals after a pull

Keep the original TypeScript `partitionBy` spelling when the key is unchanged. Adopting a pulled cast such as `CAST(ts, 'Date')` for `ts::Date` can plan a `DROP TABLE` even with clean drift. **Recreating the table deletes all rows.** Review `chkit generate --dryrun` before applying any partition change.

- `ambiguous_partition_whitespace` — Compare both expressions with the applied SQL and live key. Keep the snapshot spelling or encode the intended spaces explicitly [as for TTLs](#review-ttl-whitespace-after-upgrading).
- `invalid_partition_unicode` — Use valid Unicode or ClickHouse byte escapes. If the deployed key contains `�` (U+FFFD) in place of a lone surrogate, use the deployed value.

For a metadata-only correction, do not apply a proposed drop. Confirm the key with `SHOW CREATE TABLE` on **every target sharing the snapshot** and rule out unrelated edits or pending migrations. Preview [`chkit snapshot rebuild`](/cli/snapshot/) with `--dryrun`, rebuild once and verify [drift](/cli/drift/) on every target. For whitespace differences, follow the [pull repair procedure](/plugins/pull/#repair-whitespace-after-an-older-pull).

### Operation order

Plans normally run drops, `ALTER` statements, `CREATE DATABASE` and then creates. With renames, database creation and table or dictionary renames precede other `ALTER` statements.

Creates follow dependencies within the migration and drops reverse them. Qualify names in view SQL (for example `analytics.events`). For unqualified references, `generate` assumes the view's database, while ClickHouse uses the session database.

Review the order in `chkit generate --dryrun`, especially for cycles, renames and complex expressions. Column and TTL changes account for dependencies, but some changes need separate migrations.

- **Type changes** — When a column's type and a default that reads it change together, one `ALTER` sets both, and the default may temporarily contain a `CAST`. Keep the statement that follows, which sets the default as declared. If `migrate` still fails with code 43, for example because a TTL reads the column, remove the old expression in an earlier migration.
- **Dictionary lookups** — Create a dictionary before adding a column expression that calls `dictGet` on it. Remove the expression before dropping the dictionary.

### Risk levels

Every operation in the plan is assigned a risk level:

| Risk | Meaning | Example operations |
|------|---------|-------------------|
| `safe` | Non-destructive, no data loss | `CREATE TABLE`, `ADD COLUMN` |
| `caution` | Potentially impactful, review recommended | `ALTER TABLE` settings changes |
| `danger` | Destructive, may cause data loss | `DROP TABLE`, `DROP COLUMN` |

### Table scoping

Use [`--table` selectors](/cli/overview/#table-scope) to limit operations. An empty match warns and writes no files.

In TypeScript, scoped generation includes [database declarations](/schema/dsl-reference/#databases) for matched tables and preserves other databases in the snapshot.

### Database creation

An explicit TypeScript declaration creates a database once before its dependents. Adding a declaration for a database already represented by objects in the snapshot requires no SQL. Adding or changing an explicit engine in this case warns because chkit leaves the existing database and earlier migrations unchanged.

Removing a declaration warns and updates the snapshot on the next `generate`, even if objects remain. Neither removing a declaration nor removing the final table generates `DROP DATABASE`. Removing tables still plans their individual drops.

### Rename workflow

chkit detects potential renames through two mechanisms:

1. **Schema metadata** — set `renamedFrom` on your schema definition
2. **CLI flags** — `--rename-table old_db.old_table=new_db.new_table`, `--rename-column db.table.old_col=new_col`, and `--rename-dictionary old_db.old_dict=new_db.new_dict`

CLI flags take priority when both sources specify a mapping for the same object. Rename flags accept comma-separated values for multiple mappings.

See [dictionary rename](/schema/dsl-reference/#dictionary-rename) for the generated SQL.

Validation errors are raised for conflicting, chained, or cyclic rename mappings.

In TypeScript, use separate migrations to reuse a name, rebuild a renamed table or replace a renamed dictionary. Changes such as `ADD COLUMN` and `MODIFY TTL` can accompany a rename. A renamed column can also change its type, default, codec or comment in the same migration. If a default or the table TTL reads a named part of a renamed column, such as `s.k`, `generate` stops with `column_rename_part_read`: remove that expression in a migration of its own first.

1. Verify the source and move it to an unused name, for example `events` to `events_old`. Keep any other objects in the schema. Generate, review and apply the rename.
2. Verify the move and remove its `renamedFrom` or flag. Then create the replacement `events` or rename `events_new` to `events`. Generate, review and apply the second migration.

Selecting either table name with `--table` checks the whole rename. Omit the filter if a view takes the old name or must be dropped to free the new one.

### Extend a sorting key

In TypeScript, append one new, non-nullable column without a default to `orderBy` and keep `primaryKey` fixed. If the old primary key was implicit, explicitly set `primaryKey` to the old `orderBy` so it stays fixed. On `MergeTree`, `ReplicatedMergeTree` and `SharedMergeTree`, a compatible extension generates one `caution` operation. ClickHouse requires both actions in the same statement.

```sql
ALTER TABLE app.events ADD COLUMN IF NOT EXISTS `seq` UInt64,
  MODIFY ORDER BY (`tenant_id`, cityHash64(id), `seq`);
```

Existing rows read `0` for `seq`. A default on the new column, explicit sort directions, a single tuple expression, reordering, appending an existing column or another structural change requires a rebuild.

### Zero-downtime cutover

For a [structural change](/schema/dsl-reference/#structural-vs-alterable-properties) such as changing `index_granularity`, `generate` plans a `DROP TABLE` and a `CREATE TABLE`, which loses every row and needs `--allow-destructive`. With `--cutover db.table=key`, `generate` plans a zero-downtime cutover for that table instead: writers keep inserting into the table while chkit mirrors new inserts into a shadow table with the new definition, copies the existing rows, verifies the copy, and swaps the two tables with `EXCHANGE TABLES`.

```sh
chkit generate --name events_by_user --cutover analytics.events=id
```

- Use a unique key after `=`. Do not reuse a key in any `INSERT` until the migration completes.
- The migration keeps the old table as `<table>_previous` (`--cutover-old keep`), recorded in the snapshot as retained: `drift`, `check` and the next `generate` treat it as managed, without it appearing in your schema files. Drop it later with `--drop-retained analytics.events_previous`, a normal destructive change. With `--cutover-old drop` the migration drops it (a `danger` operation). To rename the retained table in TypeScript, pass `--drop-retained` together with its rename mapping. This generates a rename and keeps the rows.
- With `--cutover-copy backfill`, the migration stops at the copy check. [Plan and run the backfill](/plugins/backfill/#cutover-copy), then run `chkit migrate --apply` to verify and swap.
- The swap is an `exchange_tables` operation with risk `caution`; it does not need `--allow-destructive`.
- Changing only the engine arguments does not qualify for a cutover.
- Use an `Atomic` or `Replicated` database. Every replica needs ClickHouse 24.9+ and matching engines, read-only settings and columns. For a replicated snapshot created with `AS`, the replication path must include `{uuid}`. Allow strict reads (all shards available, cache disabled, overflow modes set to `throw`). If the server default differs from [`clickhouse.indexGranularity`](/configuration/overview/#mergetree-index-granularity-clickhouseindexgranularity), set the correct value and regenerate.
- For `Nested` columns, use ClickHouse 25.1+ and flattened storage (`flatten_nested = 1`). Keep the same `Nested` declaration on both sides. Omit explicit `flatten_nested`, defaults and computed expressions for these columns and exclude them from the cutover key. An explicit `flatten_nested` on other tables also requires 25.1+.
- `cutover_unsupported` — Use `MergeTree` without `clickhouse.cluster`, `ReplicatedMergeTree` with it, or `SharedMergeTree`. Exclude tables with table or column TTLs, nullable keys, Kafka consumers (even indirect), refreshable materialized view writers or `Buffer` writers. Separate table and column renames, type changes, new `CHECK` constraints and recreation of dependent views from the cutover.
- [Stop asynchronous inserts that do not wait for storage](/cli/migrate/#insert-barriers-modebarrier) before a cutover. A swap can discard buffered rows.
- On ClickHouse 26.5 to 26.11, and currently on ObsessionDB, an `INSERT` running at the moment of the swap can skip the materialized views that read the table ([fixed in 26.12](https://github.com/ClickHouse/ClickHouse/pull/136288)). The table gets its rows, but the views silently miss them. To avoid this, pause every insert that reaches the table, directly or through another materialized view, and let the running ones finish before the swap. With `--cutover-copy backfill`, writers can run during the backfill, but pause them for every `chkit migrate --apply`: the first one already swaps if there is nothing to copy.
- On ObsessionDB, an `INSERT` running at the moment of the swap can fail with code 342 (`METADATA_MISMATCH`). The table may still get its rows, so don't retry right away. Once `migrate` finishes, check the cutover keys in the live table with `SETTINGS select_sequential_consistency = 1` and insert only rows whose keys are missing. A materialized view that reads the table can count such an insert twice. Pausing inserts for the swap, as described above, avoids this.
- Until `migrate` finishes, send only inserts that both the old and the new table definition accept: if only one of them rejects an insert, the writer gets an error but the table may still have kept the rows, so check for them before you retry.
- If `migrate` stops while waiting for inserts after the swap, the new table is already live, and new inserts may also be written to the old one. Run `chkit migrate --apply` again soon to finish.

### When a cutover does not fit

A table without a unique key, a change that transforms rows, or an engine that merges rows needs a reviewed [hand-written migration](/guides/migration-workflow/#hand-written-migrations) instead of `--cutover`. chkit does not mirror the writes of such a migration or verify its copy: pause the writers from the copy until the swap, run its DDL on every replica (`ON CLUSTER` with `clickhouse.cluster`), and run `chkit drift` after it is applied.

For a replicated table created without `PRIMARY KEY` and a replication path without `{uuid}`, every replica needs ClickHouse 26.7+. If the first cutover statement stops on this check, choose one of these options.

- upgrade every replica to ClickHouse 26.7 or later and run the same `chkit migrate` command again, or
- replace the cutover as [Abandoning a failed migration](/cli/migrate/#abandoning-a-failed-migration) describes: delete the migration file, restore `chkit/meta/snapshot.json` from git to its state before the cutover was generated, run `chkit generate` without `--cutover`, and replace the generated `DROP TABLE` and `CREATE TABLE` with the hand-written migration before you apply it. Statements of the migration that ran before the cutover's first statement stay applied; that page covers them.

### Dictionary password warnings

Changing a password in a dictionary's [`SOURCE`](/schema/dsl-reference/#credentials-in-source) generates `CREATE OR REPLACE DICTIONARY`.

`generate` warns when it writes an inline `password '...'` to the migration in plain text. It can write `[HIDDEN]` without warning. Check the **redaction warning from `pull`** in the console or `warnings` in `--json`.

If [`pull`](/plugins/pull/#credential-handling-hidden-passwords) returns `[HIDDEN]`, chkit ignores the redacted source when comparing definitions. Restore the credential before creating or replacing the dictionary. Even a lifetime change writes the full `SOURCE` into the migration. The warning does not block generation.

### Experimental codec warnings

`generate` warns about the experimental [`ALP` codec](/schema/dsl-reference/#codec-columncodecspec-optional). Apply with `chkit migrate --apply --setting allow_experimental_codecs=1`.

### Quoted string defaults

A plain string such as `default: "'standard'"` stores the quotes and triggers a warning. Use `default: 'standard'` for a column or dictionary attribute. Columns also accept [SQL expressions](/schema/dsl-reference/#default-string--number--boolean--sqlexpression-optional).

### Dryrun mode

Run `chkit generate --dryrun` to review SQL and risk levels before writing files.

With an implicit database, creating an object can add a `create_database` operation (`CREATE DATABASE IF NOT EXISTS`, risk `safe`) to the plan.

### Empty mode

With `--empty`, the command skips the schema diff entirely and writes a blank, timestamped migration stub for you to hand-edit. Use it for DDL that chkit does not model — [clauses without a schema field](/cli/drift/#live-clauses-without-a-schema-field), raw `INSERT`/backfill statements, `OPTIMIZE`, manual dictionary reloads, or one-off data fixes.

The stub carries the standard migration header (with `operation-count: 0`) plus a placeholder comment. The snapshot is left untouched, so an empty migration never absorbs pending schema drift. The `--name` and `--migration-id` flags apply; without `--name`, the file defaults to `manual`. Schema-diff flags (`--table`, `--rename-table`, `--rename-column`, `--rename-dictionary`, `--dryrun`) are not used in empty mode.

[Add SQL before applying](/cli/migrate/#empty-migrations). Editing an applied migration triggers a checksum mismatch.

### Codegen integration

If the codegen plugin is configured with `runOnGenerate: true` (the default), `chkit generate` automatically runs codegen after writing migration artifacts. A codegen failure causes `generate` to fail.

### Validation errors

On `validation_failed`, check the [issue codes](/schema/dsl-reference/#validation-rules) and messages in `issues`. The command exits 1 without writing a migration or snapshot.

### Migration data-copy warnings

`generate` checks saved migrations and planned SQL, including dry runs. Standalone `INSERT` and data-reading or exporting `SELECT` statements trigger a warning. Guards, barriers and backfill assertions are excluded. Use [resumable backfills](/plugins/backfill/) for large copies.

Warnings leave the exit status unchanged. Text output prefixes each message with `Warning:`. JSON includes the messages in `warnings`, for example `{"warnings": ["copy.sql, statement 1: Data copies …"]}`.

## Examples

**Generate a named migration:**

```sh
chkit generate --name add_users_table
```

**Preview changes without writing files:**

```sh
chkit generate --dryrun
```

**Scaffold a blank manual migration:**

```sh
chkit generate --empty --name backfill_signups
```

**Scope to a specific table:**

```sh
chkit generate --table analytics.events
```

**Explicit table rename:**

```sh
chkit generate --rename-table old_db.users=new_db.accounts
```

**Explicit column rename:**

```sh
chkit generate --rename-column analytics.events.old_name=new_name
```

**Change a populated table's sort key without downtime:**

```sh
chkit generate --name events_by_user --cutover analytics.events=id
```

**Copy with the backfill plugin and drop the old table afterwards:**

```sh
chkit generate --name events_by_user --cutover analytics.events=id --cutover-copy backfill --cutover-old drop
```

**Drop the table a cutover kept:**

```sh
chkit generate --name drop_events_previous --drop-retained analytics.events_previous
```

**Explicit dictionary rename:**

```sh
chkit generate --rename-dictionary old_db.old_dict=new_db.new_dict
```

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | Validation error |

## JSON output

### Plan mode (`--dryrun`)

```json
{
  "command": "generate",
  "schemaVersion": 1,
  "scope": { "enabled": false },
  "mode": "plan",
  "operationCount": 2,
  "riskSummary": { "safe": 2, "caution": 0, "danger": 0 },
  "operations": [
    { "type": "create_database", "key": "database:default", "risk": "safe", "sql": "CREATE DATABASE IF NOT EXISTS default;" },
    { "type": "create_table", "key": "default.users", "risk": "safe", "sql": "CREATE TABLE ..." }
  ],
  "renameSuggestions": [],
  "warnings": []
}
```

### Apply mode (default)

```json
{
  "command": "generate",
  "schemaVersion": 1,
  "scope": { "enabled": false },
  "migrationFile": "./chkit/migrations/20260604104251_add_users_table.sql",
  "snapshotFile": "./chkit/meta/snapshot.json",
  "definitionCount": 3,
  "operationCount": 2,
  "riskSummary": { "safe": 2, "caution": 0, "danger": 0 },
  "warnings": []
}
```

### Cutover

A plan or apply with `--cutover` adds a `cutovers` array:

```json
{
  "cutovers": [
    {
      "table": "analytics.events",
      "key": ["id"],
      "copy": "migration",
      "oldTable": "keep",
      "shadow": "analytics.events__cutover_20260604104251",
      "mirror": "analytics.events__cutover_20260604104251_mirror",
      "snapshot": "analytics.events__cutover_20260604104251_snapshot",
      "columns": ["id", "user_id", "event_type", "occurred_at"],
      "retainedAs": "analytics.events_previous",
      "nextSteps": ["chkit migrate --apply"]
    }
  ]
}
```

### Empty mode (`--empty`)

```json
{
  "command": "generate",
  "schemaVersion": 1,
  "mode": "empty",
  "migrationFile": "./chkit/migrations/20260604104251_backfill_signups.sql"
}
```

### Validation error

```json
{
  "command": "generate",
  "schemaVersion": 1,
  "error": "validation_failed",
  "issues": [
    {
      "code": "column_default_looks_like_expression",
      "kind": "table",
      "database": "analytics",
      "name": "events",
      "message": "Table analytics.events column \"updated_at\" has default \"now64(3)\", a plain string that looks like a SQL function call. Plain strings render as quoted literals (DEFAULT 'now64(3)'), which ClickHouse rejects for type DateTime64(3, 'UTC'). Use default: { expression: \"now64(3)\" } to render DEFAULT now64(3). If chkit misjudged the type and the column should store this text, use default: { expression: \"'now64(3)'\" }."
    }
  ]
}
```

## Related commands

- [The migration workflow](/guides/migration-workflow/) — what to commit alongside the SQL
- [`chkit init`](/cli/init/) — scaffold a project before your first generate
- [`chkit migrate`](/cli/migrate/) — apply generated migrations to ClickHouse
- [`chkit codegen`](/cli/codegen/) — manually trigger type generation
- [`chkit snapshot`](/cli/snapshot/) — rebuild `snapshot.json` after two branches conflict on it
