---
title: "chkit generate"
description: "Diff schema definitions against the last snapshot and produce migration SQL."
sidebar:
  order: 3
---

Compares your current schema definitions against the previous snapshot, computes a migration plan, and writes migration SQL and an updated snapshot.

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

1. Loads your config and schema definitions
2. Reads the previous snapshot from `metaDir/snapshot.json`
3. Computes a diff between old and new definitions using `planDiff()` from `@chkit/core`
4. Produces an ordered list of SQL operations (see [Operation order](/cli/generate/#operation-order))

In TypeScript, re-indenting a view query or editing its comments leaves the plan unchanged. Whitespace inside quotes and heredocs counts in view queries, TTLs and partition keys. When a pull spells the same tab as `'a\tb'` instead of `'a\x09b'`, TypeScript keeps ordinary and materialized views with otherwise identical queries. See [SQL fragments](/schema/dsl-reference/#sql-fragments).

If there are no differences, no migration file is created. Editing only a TypeScript table's [initial SELECT](/schema/dsl-reference/#initial-load-from-a-select) updates the snapshot without generating SQL.

### Review TTL whitespace after upgrading

Older versions of chkit could store `'A B'` in a TypeScript TTL when the schema said `'A  B'`. Correcting the predicate can immediately expire different rows. If a new quoted value or identifier would match one in the snapshot after collapsing whitespace, `generate` and `snapshot rebuild` stop before writing files. This also applies when you change the interval or add a rule. An exact value already present in the TTL needs no confirmation.

Run `chkit generate --dryrun --json` to see the old and new TTLs in the `ambiguous_ttl_whitespace` issue.

Compare the rules with `SHOW CREATE TABLE` on each target. To keep the deployed rule, use its original one-space value in the schema. To adopt the two-space value, [interpolate it](/schema/dsl-reference/#interpolating-schema-sql-in-typescript) or use explicit ClickHouse escapes.

```ts
import { sql } from '@chkit/core'

const label = 'A  B'
const ttl = sql`ts + INTERVAL 1 DAY DELETE WHERE label = ${label}`.sql
```

Run `chkit generate` and review the new `MODIFY TTL` before applying it. The example emits `'A\x20\x20B'`. Leave applied SQL files intact.

Check the preview for views too. If the snapshot lost whitespace in a view query, `generate` plans to drop and recreate the view. For a materialized view, pause writes to its source during the replacement or account for inserts that miss the target in that interval. Review which rows the corrected query will select.

### Constraints and dictionary sources after upgrading

In TypeScript, whitespace can change which rows a `CHECK` accepts, which condition ClickHouse trusts for an `ASSUME`, or which file a dictionary reads. Older versions could also turn line breaks in a dictionary `QUERY` into spaces. If collapsing whitespace in a new quoted value would match a snapshot value, `generate` and `snapshot rebuild` stop before writing. This applies even during a rename or lifetime edit.

Look for `ambiguous_constraint_whitespace` on a named constraint, `ambiguous_dictionary_source_whitespace` on a dictionary source or `ambiguous_dictionary_layout_whitespace` on a layout such as an `SSD_CACHE` path. Dictionary diagnostics omit the values because they can contain credentials.

Compare the applied migration with the live definition. Keep the stored spelling in the schema to retain its behavior. To choose two spaces explicitly, use ClickHouse escapes or interpolate the value.

```ts
import { sql } from '@chkit/core'

const check = sql`s != ${'A  B'}`.sql
const source = sql`FILE(PATH ${'/var/lib/clickhouse/user_files/A  B.csv'} FORMAT 'CSV')`.sql

const query = `SELECT id, label
FROM app.labels`
const querySource = sql`CLICKHOUSE(QUERY ${query})`.sql
```

If `pull` returned a [redacted source](#dictionary-password-warnings), chkit ignores the source when comparing definitions and still checks the layout. **Restore the credential before creating or replacing the dictionary.** Even a lifetime change writes the full `SOURCE` into the migration.

Review `chkit generate --dryrun` before generating a migration. Keep a dictionary rename and a source change in separate migrations. The preview also shows any skip indexes or projections that need to be dropped and added again. Spacing around punctuation in a pulled view, constraint, skip index or projection normally preserves it, including existing index and projection data. Pulling a standalone comparison such as `flag = TRUE` as `flag = true` also keeps these objects. A view can still be replaced if ClickHouse adds parentheses around conditions joined by `AND` or respells literals in expressions such as `flag IN (TRUE)`. Changing the value to `false` or quoting `"true"` as a column still changes the plan. Shorthand casts (`::`) compare as written. When only the spelling of a supported string escape changes and the surrounding tokens match, these definitions need no replacement.

### Partition literals after a pull

TypeScript preserves whitespace inside quoted `partitionBy` values. Spacing around punctuation can change on pull, so `id%4` and `id % 4` keep the same table. ClickHouse can also remove parentheses around the whole key, so `((id % 4))` matches `id % 4`. ClickHouse can write bare literals in lowercase or shorten `infinity` to `inf`. For example, `flag = TRUE` matches `flag = true`. Identifier case, operator spelling, tuple boundaries and parentheses inside the key still matter. When the surrounding SQL tokens match, `generate` compares string literals and quoted column names by their bytes. Adopting a pulled `s = 'a\tb'` in place of `s = 'a\x09b'` keeps the table. A literal backslash followed by `t` (`s = 'a\\tb'`) changes the partition key and still plans a destructive rebuild. Shorthand casts (`::`), unsupported expressions and unknown escapes compare as written.

Older servers can store `tuple(toYYYYMM(ts), id)` as `(toYYYYMM(ts), id)`. These spellings match when the lowercase `tuple` call is the whole key and lists at least two items. Each item can be a column, a call like `length(s)` with one column argument, or a column modulo a positive integer such as `id % 4`. Keep the original spelling for nested tuples, grouped items, casts and more complex expressions.

ClickHouse can remove quotes from ordinary column names. For example, `toYYYYMM("date")` matches `toYYYYMM(date)`. This also works for a column named `timestamp`. A string after `DATE` or `TIMESTAMP` can instead form a typed literal. Keep the original spelling for literal words, expression keywords, function names and special arguments such as the unit in `dateDiff(day, a, b)`. Quoting them can change what ClickHouse reads. For example, bare `infinity` is a number while `"infinity"` names a column.

ClickHouse stores `ts::Date` and `CAST(ts AS Date)` as `CAST(ts, 'Date')`. Keep the original `partitionBy` spelling for these casts and for quoted names next to word operators such as `IN` or `LIKE`. Switching to the stored spelling can plan a destructive rebuild even when `drift` is clean.

A lone UTF-16 surrogate in `partitionBy` would become U+FFFD in the migration file. Both `generate` and `snapshot rebuild` stop with `invalid_partition_unicode` before writing files. Use valid Unicode or write the intended bytes as ClickHouse escapes.

If an older snapshot kept a lone surrogate but the applied key contains `�` (U+FFFD), use `�` in the schema. For this correction or to adopt the stored `CAST` spelling, do not apply a proposed `DROP TABLE`.

Rebuilding changes the baseline for every target sharing the snapshot. On each target, confirm that `partitionBy` matches the live key in `SHOW CREATE TABLE` and that there are no other pending schema edits. Only then run [`chkit snapshot rebuild`](/cli/snapshot/) once and require a clean [`chkit drift`](/cli/drift/) on every target. After a rebuild, `chkit generate --dryrun` compares the schema with the snapshot just written from it. Zero operations can hide a missing migration.

Older versions could turn `'A  B'` into `'A B'`. If collapsing whitespace in a new quoted value would match a snapshot value, even alongside other edits, `generate` and `snapshot rebuild` stop and show both expressions in the `ambiguous_partition_whitespace` issue. Check the applied SQL and the live table. To keep the old behavior, use the snapshot spelling. To choose two spaces explicitly, use the `sql` tag or write `'A\x20\x20B'` in SQL. Review `generate --dryrun` before proceeding. A real partition change can drop the table and its rows.

### Operation order

Operations run in groups. Without a rename, the order is drops, then `ALTER` statements, then `CREATE DATABASE`, then creates. When a rename is applied (a `--rename-*` flag or `renamedFrom`), the order is drops, then `CREATE DATABASE`, then table and dictionary renames, then the other `ALTER` statements (column renames included), then creates. Creates run tables first, then views, then dictionaries and materialized views; drops run one object type at a time. Dropping a skip index, constraint or projection runs before the other `ALTER` statements, so it never blocks dropping or changing a column it reads. Each group is sorted by name, except that the column statements of a table (`ADD`, `MODIFY`, `DROP` and `RENAME COLUMN`) and its TTL change (`MODIFY TTL` or `REMOVE TTL`) are ordered by the columns they read and remove:

- an `ADD COLUMN` or `MODIFY COLUMN` whose new `DEFAULT`, `MATERIALIZED` or `ALIAS` expression reads a column, or a `MODIFY TTL` that reads it, runs after the `ADD COLUMN` of that column, or the `RENAME COLUMN` to its name;
- a `DROP COLUMN` runs after the `MODIFY COLUMN` or `DROP COLUMN` of every column whose old expression reads it, and after the TTL change when the old TTL reads it, since ClickHouse refuses to drop a column something still reads. A `RENAME COLUMN` needs no such wait: ClickHouse rewrites the expressions and the TTL that read the old name;
- a `MODIFY COLUMN` whose new expression would close a cycle with the old expressions of other columns runs after the `MODIFY COLUMN` that removes the old read, since ClickHouse rejects a cycle (`Cyclic alias detected`). For example, when `z DEFAULT a` drops its default and `a` changes to `DEFAULT z`, `z` is changed first. When more than one `MODIFY COLUMN` could break the cycle, the first one in name order runs first: from `b DEFAULT c` and `c DEFAULT a`, changing to `a DEFAULT b`, `b DEFAULT id` and `c DEFAULT id` runs `b`, then `a`, then `c`. That breaker can be a column's `REMOVE DEFAULT`, which then runs before the `MODIFY COLUMN` that closes the cycle while the column's own `MODIFY COLUMN` runs later. A plan that closes no cycle in name order keeps that order. So does a table whose cycle no change can break. A `RENAME COLUMN` keeps its column on the cycle under the new name, since ClickHouse rewrites the expressions that read the old name; a table with a rename from or to a keyword or literal name (such as `true` or `not`, in any case) or a dotted name keeps the name order, since ClickHouse rewrites a read of a column renamed to `true` as the literal and one renamed to `not` as the operator. This reordering also only covers tables whose column expressions use nothing but the table's columns, function calls, number and string literals (including `NULL`, `TRUE` and `FALSE`), operators (including `AND`, `OR` and `NOT`), parentheses, and `CAST(x AS T)` or `x::T`. Any other syntax, such as `INTERVAL`, `CASE`, a lambda, an alias, `.` access, a call that can take a date unit (`dateDiff`, `date_add`, `extract` and the like, in any form), a column named like an expression keyword (such as `case`, `date` or `interval`) written without backquotes, or a column named `not`, `true`, `false`, `inf`, `nan` or `infinity` even in backquotes (the cycle check of `ALTER` reads those as an operator or a literal), may be read wrong, so that table keeps the name order. A table whose cycles take too long to check also keeps the name order.

A name followed by `(` is a function call, not a column. Neither is a lambda parameter inside its lambda (`c` in `arrayMap(c -> c + 1, arr)`), nor a type in `CAST(x AS T)` or `x::T`. These rules apply to column expressions and to the table TTL alike. Columns that read each other in a cycle keep the name order. Statements for the same column keep their planned order: removing a column's expression (`REMOVE DEFAULT` or `REMOVE MATERIALIZED`) or codec (`REMOVE CODEC`) runs before the column's `MODIFY COLUMN`. The ordered statements take the places the table's column and TTL statements had, so a `DROP COLUMN` that waits for the TTL change can run after the table's other `ALTER` statements, such as a setting change.

A keyword reads no column of the same name: `NULL`, `TRUE`, `FALSE`, `inf`, `nan`, `infinity` and `NOT` never do, and the words of `CASE … WHEN … THEN … ELSE … END`, `IS`, `IN`, `LIKE`, `BETWEEN`, `AND`, `OR`, `FROM`, `FOR`, `DIV`, `MOD` and `AS` don't after an operand (`x IS NULL`, `substring(s FROM 1)`). Neither does the alias name in `x AS alias`. As in ClickHouse, the same word where an operand belongs reads its column (`end + 1`, `THEN end`), and so does a quoted name. Where chkit can't tell which one it is, it keeps the read.

A `MODIFY COLUMN` that changes a column's type runs after the `ADD`, `MODIFY` or `DROP COLUMN` of every column, and the TTL change, whose old expression reads the column and whose new one no longer does, and before the statements whose new expression or TTL starts reading it, since ClickHouse checks every expression of the table against the new type (code 43). For example, when `a` changes from `String` to `UInt64` and `b DEFAULT length(a)` becomes `b DEFAULT 0`, `b` is changed first. `generate` can't tell which types an expression accepts, so other orders stay: a statement whose old and new expression both read the column stays on its side of the type change, and type changes keep their order among themselves. When the old and the new expression both need their own type, as from `b DEFAULT length(a)` to `b DEFAULT a + 1`, no order works: split the change into two migrations, removing `b`'s default first. A move that would conflict with another ordering rule is left out. The plan keeps its order when the moves would move a statement past another `ALTER` (such as `ADD INDEX`) or change the order of the `ADD COLUMN` and `DROP COLUMN` statements among themselves or of the type changes. A table with a column rename in the same migration keeps its order, and so does a table whose column expressions would read each other in a cycle at some step with the moves (counting lambda parameters, as the cycle check of `ALTER` does). That is usually the case when its name order closes a temporary cycle, which the repair above then breaks. The other tables of the plan can still keep their moves.

`generate` then reorders creates and drops by the dependencies between the objects in the migration: an object is created after every object it reads and dropped before them. A view that reads another view, a materialized view, or a dictionary is created after it, even when its name sorts first. Dependencies come from:

- `database.name` references in a view or materialized view query, including subqueries, joins, and `IN` clauses
- unqualified names directly after `FROM` or `JOIN`, resolved against the view's own database (CTE names are skipped)
- the name argument of `dictGet` and its variants, `dictHas`, `dictIsIn`, `joinGet`, and the `dictionary()` table function, as a string (`'analytics.users_dict'`) or a name (`analytics.users_dict`, `users_dict`); either form without a database resolves against the object's own database
- a materialized view's `to` table and `refresh.dependsOn` views
- the column expressions (`DEFAULT`, `MATERIALIZED`, `ALIAS`, and `EPHEMERAL`) of a table that is created or dropped, such as a default that calls `dictGet`
- a dictionary's `CLICKHOUSE` source, as `TABLE`/`DB` or `QUERY`

Apart from those name arguments and source parameters, names inside string literals and comments are ignored. A quoted name or string is read as ClickHouse reads it: `` `events\x5fraw` `` is `events_raw`, while `` `raw\q` `` keeps its backslash. Objects with no dependency inside the migration keep the kind-then-name order, and objects that reference each other in a cycle keep that order among themselves. Only dependencies inside the migration count: a refreshable materialized view whose `DEPENDS ON` target already exists is ordered like any other object.

`ALTER` statements are not reordered. A migration that adds or modifies a column whose expression calls `dictGet` on a dictionary created in the same migration fails, because the `ALTER` runs before the dictionary exists. A migration that drops a dictionary and also drops or changes the column expression that calls it fails too, because the dictionary drop runs first. Split such a change into two migrations: create the dictionary first, or change the column first.

Qualify names in view SQL (`analytics.events`, not `events`). ClickHouse resolves an unqualified name against the session's current database, which `generate` can't see, so `generate` assumes the view's own database.

### Risk levels

Every operation in the plan is assigned a risk level:

| Risk | Meaning | Example operations |
|------|---------|-------------------|
| `safe` | Non-destructive, no data loss | `CREATE TABLE`, `ADD COLUMN` |
| `caution` | Potentially impactful, review recommended | `ALTER TABLE` settings changes |
| `danger` | Destructive, may cause data loss | `DROP TABLE`, `DROP COLUMN` |

### Table scoping

The `--table` flag limits operations to tables matching a selector:

- `database.table` — exact match
- `database.prefix*` — prefix wildcard in a specific database
- `table` — matches across all databases

An empty match set emits a warning and produces no output.

In TypeScript, scoped generation includes [database declarations](/schema/dsl-reference/#databases) for matched tables and preserves other databases in the snapshot.

### Database creation

An explicit TypeScript declaration creates a database once before its dependents. Adding a declaration for a database already represented by objects in the snapshot requires no SQL. Adding or changing an explicit engine in this case warns because chkit leaves the existing database and earlier migrations unchanged.

Removing a declaration warns and updates the snapshot on the next `generate`, even if objects remain. Neither removing a declaration nor removing the final table generates `DROP DATABASE`. Removing tables still plans their individual drops.

### Rename workflow

chkit detects potential renames through two mechanisms:

1. **Schema metadata** — set `renamedFrom` on your schema definition
2. **CLI flags** — `--rename-table old_db.old_table=new_db.new_table`, `--rename-column db.table.old_col=new_col`, and `--rename-dictionary old_db.old_dict=new_db.new_dict`

CLI flags take priority when both sources specify a mapping for the same object. Rename flags accept comma-separated values for multiple mappings.

A dictionary rename emits a single `RENAME DICTIONARY IF EXISTS ... TO ...` statement instead of a `drop_dictionary` + `create_dictionary` pair — see [Dictionary rename](/schema/dsl-reference/#dictionary-rename).

Validation errors are raised for conflicting, chained, or cyclic rename mappings.

In TypeScript, use two migrations to reuse a table or dictionary name. For example, to rename `events` to `events_old` and create a new `events`, first generate and apply the rename alone. Then remove `renamedFrom` or omit the rename flag, add the replacement with its optional initial `SELECT`, and generate the second migration.

The same sequence applies when the renamed table needs a rebuild or the dictionary needs `CREATE OR REPLACE`. Changes such as `ADD COLUMN` and `MODIFY TTL` can still accompany a rename. Selecting either table name with `--table` checks the entire rename. If a view takes the old name or must be dropped to free the new one, omit `--table` so the migration includes the view change.

If the destination already exists, keep both objects in the schema and verify the intended source. Choose an unused destination or move the existing object first. For example, suppose a table or dictionary named `events_new` should take the name `events`.

1. Keep `events_new` unchanged and rename `events` to an unused name such as `events_old`. Generate, review and apply this migration.
2. Verify that the original `events` is now `events_old`. Remove `renamedFrom` from `events_old` or omit the flag for that completed move. Otherwise `generate` rejects the two mappings as a chain.
3. Keep `events_old` and generate the rename from `events_new` to `events`. Review and apply this second migration.

### Extend a sorting key

In TypeScript, append one new, non-nullable column without a default to `orderBy` and keep `primaryKey` fixed. If the old primary key was implicit, explicitly set `primaryKey` to the old `orderBy` so it stays fixed. On `MergeTree`, `ReplicatedMergeTree` and `SharedMergeTree`, a compatible extension generates one `caution` operation. ClickHouse requires both actions in the same statement.

```sql
ALTER TABLE app.events ADD COLUMN IF NOT EXISTS `seq` UInt64,
  MODIFY ORDER BY (`tenant_id`, cityHash64(id), `seq`);
```

Existing rows read `0` for `seq`. Declaring `seq UInt64 DEFAULT 7` instead requires a rebuild because ClickHouse rejects a default on a new sorting column in this `ALTER` (error 36). Unrelated changes keep their own operations. Keys with an explicit sort direction or a single tuple expression do not qualify. Reordering the key, appending an existing column, changing the primary key or making another structural change still requires a rebuild.

### Zero-downtime cutover

For a [structural change](/schema/dsl-reference/#structural-vs-alterable-properties) such as changing `index_granularity`, `generate` plans a `DROP TABLE` and a `CREATE TABLE`, which loses every row and needs `--allow-destructive`. With `--cutover db.table=key`, `generate` plans a zero-downtime cutover for that table instead: writers keep inserting into the table while chkit mirrors new inserts into a shadow table with the new definition, copies the existing rows, verifies the copy, and swaps the two tables with `EXCHANGE TABLES`.

```sh
chkit generate --name events_by_user --cutover analytics.events=id
```

- The value after `=` names the columns that identify a row (a unique key). No `INSERT` may reuse an existing key until the migration completes; the copy tells copied rows from mirrored rows by it.
- The migration keeps the old table as `<table>_previous` (`--cutover-old keep`), recorded in the snapshot as retained: `drift`, `check` and the next `generate` treat it as managed, without it appearing in your schema files. Drop it later with `--drop-retained analytics.events_previous`, a normal destructive change. With `--cutover-old drop` the migration drops it (a `danger` operation). To rename the retained table in TypeScript, pass `--drop-retained` together with its rename mapping. This generates a rename and keeps the rows.
- With `--cutover-copy backfill` the migration stops at the copy check; `chkit plugin backfill plan --cutover analytics.events` copies the rows, then `chkit migrate --apply` verifies and swaps.
- The verify compares every copied row with the original by a hash. ClickHouse can write aggregate states such as `uniq`, `groupUniqArray` or `sumMap` in another byte order when it copies them, so the verify ignores the byte order of those states.
- The swap is an `exchange_tables` operation with risk `caution`; it does not need `--allow-destructive`.
- A cutover is refused when only the engine arguments change: it tells the old table from the new one by engine name, sorting key, primary key, partition key and read-only settings.
- The cutover's first statement checks that every replica runs ClickHouse 24.9 or later. It also checks, on every replica, that the table uses the engine the schema declares, stores the read-only settings the migration expects and no column that the schema does not declare, that it has every column the copy writes with the type the schema declares, that it computes the columns the schema declares `ALIAS` or `EPHEMERAL` and stores the others, and, when the snapshot is created `AS` the table, that its replication path (the engine's first argument) has `{uuid}` and that it has no TTL, before anything is created or copied. It runs with chkit's strict read settings (`skip_unavailable_shards = 0`, no query cache, every overflow mode `'throw'`), so a profile, the connection URL or `--setting` can't make it skip a replica or pass on a cached or partial result. A settings constraint that fixes one of them at another value makes it fail before anything is created. A table that does not declare `index_granularity` stores the server's default, which chkit takes from [`clickhouse.indexGranularity`](/configuration/overview/#mergetree-index-granularity-clickhouseindexgranularity) (8192 by default). If they differ, the migration stops there: set `clickhouse.indexGranularity` to the server's value and generate the cutover again.
- The cutover mirrors and copies a `Nested` column as flattened columns such as `n.x` and creates its tables with `flatten_nested = 1`, which needs ClickHouse 25.1 or newer. The first statement refuses the cutover if the live table stores a `Nested` column as one column (`flatten_nested = 0`) or the server is older than 25.1. A cutover that writes an explicit `flatten_nested` setting from the schema also needs ClickHouse 25.1 or newer and refuses an older server at the first statement. `generate` refuses a `Nested` column with a `DEFAULT`, `MATERIALIZED`, `ALIAS` or `EPHEMERAL` expression, a `Nested` key column, a table with `Nested` columns that sets `flatten_nested` itself, and a column declared as `Nested` in one definition and as its flattened `Array` columns in the other.
- A cutover is refused, with a `cutover_unsupported` validation issue, for engines other than `MergeTree`, `ReplicatedMergeTree` and `SharedMergeTree`, a `Replicated` table without `clickhouse.cluster`, a Nullable key, a TTL, a column whose type changes or that is renamed in the same migration, a renamed table, a new `CHECK` constraint, and writers chkit cannot follow (a Kafka-style consumer, directly or through intermediate tables, a refreshable materialized view or a `Buffer` table writing into the table). A view that reads from or writes into the table and is recreated in the same migration is refused too.
- `migrate` stops a cutover, at its first step and before the swap, while asynchronous inserts with `wait_for_async_insert = 0` reach the table: ClickHouse drops their buffered rows when the table is swapped.

### When a cutover does not fit

A table without a unique key, a change that transforms rows, or an engine that merges rows needs a reviewed [hand-written migration](/guides/migration-workflow/#hand-written-migrations) instead of `--cutover`. chkit does not mirror the writes of such a migration or verify its copy: pause the writers from the copy until the swap, run its DDL on every replica (`ON CLUSTER` with `clickhouse.cluster`), and run `chkit drift` after it is applied.

The cutover's first statement also refuses a `Replicated` table created without `PRIMARY KEY` whose replication path in the schema has no `{uuid}`, while a replica runs ClickHouse older than 26.7: the cutover's snapshot then takes `PRIMARY KEY` from the schema, and the table's parts do not attach to it. The statement creates and copies nothing, so either:

- upgrade every replica to ClickHouse 26.7 or later and run the same `chkit migrate` command again, or
- replace the cutover as [Abandoning a failed migration](/cli/migrate/#abandoning-a-failed-migration) describes: delete the migration file, restore `chkit/meta/snapshot.json` from git to its state before the cutover was generated, run `chkit generate` without `--cutover`, and replace the generated `DROP TABLE` and `CREATE TABLE` with the hand-written migration before you apply it. Statements of the migration that ran before the cutover's first statement stay applied; that page covers them.

### Dictionary password warnings

A dictionary's `SOURCE(...)` clause is a raw string (see [Credentials in `source`](/schema/dsl-reference/#credentials-in-source)), so any credentials it embeds are written verbatim into the generated migration SQL — ClickHouse has no DDL-level secret substitution. A password change is a real diff like any other field change and produces a `CREATE OR REPLACE DICTIONARY` migration.

`generate` warns when a dictionary being created or replaced this run has a literal `password '...'` in its `SOURCE(...)` — it will land in the committed migration file as plain text. This prints to the console and is included as a `warnings` array in `--json` output.

When [`chkit pull`](/plugins/pull/#credential-handling-hidden-passwords) returns a source containing `[HIDDEN]`, changing the source alone does not trigger a migration. If a create or replacement would write a redacted password, URL, URI or header value, `generate` warns you to restore the credential. The warning is advisory. Check `generate --dryrun` before writing the migration.

### Experimental codec warnings

`generate` warns about every operation that sets the experimental [`ALP` codec](/schema/dsl-reference/#codec-columncodecspec-optional), which ClickHouse rejects unless `allow_experimental_codecs` is 1. Apply such a migration with `chkit migrate --apply --setting allow_experimental_codecs=1`. The warning prints to the console and is included in the `warnings` array of `--json` output.

### Quoted string defaults

`generate` warns when a plain string default, on a column or a dictionary attribute, is itself a quoted SQL string literal such as `default: "'standard'"`. It renders `DEFAULT '''standard'''`, so the stored value keeps the quotes. The warning names the table and column (or dictionary and attribute) and the fixes: `default: 'standard'` for the value, or `default: { expression: "'standard'" }` for SQL. The migration is still generated, because a value may contain quotes. The warning prints to the console and is included in the `warnings` array of `--json` output.

### Dryrun mode

With `--dryrun`, the command prints the migration plan (operations with risk levels and SQL) without writing any files. Useful for previewing changes before committing.

For implicit databases, plans that create objects include a `create_database` operation (`CREATE DATABASE IF NOT EXISTS`, risk `safe`), so a single new table reports `operationCount: 2` — the `create_database` plus the `create_table`. The `CREATE DATABASE` is idempotent and a no-op if the database already exists.

### Empty mode

With `--empty`, the command skips the schema diff entirely and writes a blank, timestamped migration stub for you to hand-edit. Use it for DDL that chkit does not model — raw `INSERT`/backfill statements, `OPTIMIZE`, manual dictionary reloads, or one-off data fixes.

The stub carries the standard migration header (with `operation-count: 0`) plus a placeholder comment. The snapshot is left untouched, so an empty migration never absorbs pending schema drift. The `--name` and `--migration-id` flags apply; without `--name`, the file defaults to `manual`. Schema-diff flags (`--table`, `--rename-table`, `--rename-column`, `--rename-dictionary`, `--dryrun`) are not used in empty mode.

`chkit migrate` picks the file up like any other migration and applies it in filename order. Until the stub contains at least one SQL statement, `chkit migrate --apply` refuses to run and lists it (see [empty migrations](/cli/migrate/#empty-migrations)), so an unfinished stub is never recorded as applied. Editing a migration after it has run triggers a checksum mismatch.

### Codegen integration

If the codegen plugin is configured with `runOnGenerate: true` (the default), `chkit generate` automatically runs codegen after writing migration artifacts. A codegen failure causes `generate` to fail.

### Validation errors

Schema validation issues (such as invalid definitions) produce a `validation_failed` error with structured issue codes and messages. The process exits with code 1 and writes no migration or snapshot. For example, a function call written as the plain string `DEFAULT` of a column that cannot hold a string (`default: 'now64(3)'` on a `DateTime64` column) fails with `column_default_looks_like_expression` instead of producing a migration that ClickHouse rejects. See [Validation rules](/schema/dsl-reference/#validation-rules) for every code.

### Migration data-copy warnings

`generate` warns about standalone `INSERT` and data-reading/exporting `SELECT` statements in saved migration files and newly planned SQL in schema-diff modes (including dry runs), excluding ordinary DDL definitions, `assert_backfill` SELECTs, `SELECT throwIf(...)` guards and SELECT barriers; this warning never changes the exit status. Text prints `Warning: copy.sql, statement 1: Data copies should usually run as resumable backfill jobs; small copies in migrations are acceptable.`; JSON includes the same message without the `Warning: ` prefix in its `warnings` string array, for example `{"warnings": ["copy.sql, statement 1: Data copies …"]}`.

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

- [The migration workflow](/guides/migration-workflow/) — why generate is offline, and what to commit alongside the SQL
- [`chkit init`](/cli/init/) — scaffold a project before your first generate
- [`chkit migrate`](/cli/migrate/) — apply generated migrations to ClickHouse
- [`chkit codegen`](/cli/codegen/) — manually trigger type generation
- [`chkit snapshot`](/cli/snapshot/) — rebuild `snapshot.json` after two branches conflict on it
