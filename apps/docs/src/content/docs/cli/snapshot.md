---
title: "chkit snapshot"
description: "Rebuild snapshot.json from your schema definitions, for example after two branches conflict on it."
sidebar:
  order: 12
---

Rewrites `chkit/meta/snapshot.json` from your schema definitions without writing a migration, for example when two branches that each ran `chkit generate` conflict on it.

## Synopsis

```
chkit snapshot rebuild [flags]
```

## Flags

| Flag | Type | Default | Description |
|------|------|---------|-------------|
| `--dryrun` | boolean | `false` | Print the report without writing `snapshot.json` |

Global flags documented on [CLI Overview](/cli/overview/#global-flags). `rebuild` always covers the whole schema and rejects `--table`.

## Behavior

### Why snapshot.json conflicts

`chkit generate` writes the whole snapshot, including `generatedAt`. Two branches can conflict even when they change unrelated objects. Accepting either file can discard changes from the other branch.

While the file has conflict markers, `generate`, `migrate` (except `migrate --abandon`), `drift`, and `check` stop with `Snapshot ... contains unresolved merge conflict markers`.

### Rebuild

`rebuild` runs the `onConfigLoaded` and `onSchemaLoaded` hooks and validates the schema before writing. It skips the write for `--dryrun` or an unchanged snapshot. TypeScript needs a connection only for [inferred columns](/schema/dsl-reference/#initial-load-from-a-select) missing from the previous snapshot.

The report lists each entry that differs by its key: `+` added, `-` removed, `~` changed (for example `~ view:app.events_by_source`). The comparison ignores `generatedAt`, key order, and formatting. If the existing file has unresolved merge conflict markers, is empty, or cannot be read as a snapshot, the report says so and the command rebuilds without a comparison. With nothing to compare, `--dryrun` only checks that the definitions load and pass validation; review the rebuilt file with git instead (see [Review the result](#review-the-result)).

Config functions (`defineConfig((env) => ...)`) and plugin hooks receive `command: 'snapshot'` during a rebuild. A config or plugin that only acts when the command is `generate` makes the rebuilt snapshot differ from the one `generate` writes, so treat `snapshot` like `generate`.

:::caution
A rebuild records the entire schema as migrated. It can hide missing migrations from `chkit generate`.
:::

### Before you rebuild

- Generate and commit migrations for every schema change, including any needed after an upgrade. Require zero operations from `chkit generate --dryrun` on each branch before merging or rebasing.
- For a [whitespace repair](/plugins/pull/#repair-whitespace-after-an-older-pull), verify every target already has the intended schema before rebuilding without a migration.

### When not to rebuild

- **The file is damaged but committed, and no merge or rebase is in progress.** Restore the committed version with `git checkout HEAD -- chkit/meta/snapshot.json`. During a merge or rebase, `HEAD` holds only one side of the conflict.
- **You abandoned a failed migration to generate it again** (for example with `chkit migrate --abandon`). Restore `snapshot.json` from git to its state before that migration was generated. A rebuild records the current schema, so the following `generate` would plan nothing.
- **You scope `generate` with `--table`.** A scoped `generate` leaves the entries of other tables behind the schema on purpose. A rebuild records every definition and does not support `--table`.

### Review the result

Compare the rebuilt snapshot with both sides before committing. A zero-operation `chkit generate --dryrun` only confirms the schema matches the new snapshot.

```sh
git diff HEAD -- chkit/meta/snapshot.json
git diff MERGE_HEAD -- chkit/meta/snapshot.json    # during a merge
git diff REBASE_HEAD -- chkit/meta/snapshot.json   # during a rebase
```

Trace each difference to a migration on the other branch. Run [`chkit drift`](/cli/drift/) where all migrations are applied and verify [excluded properties](/cli/drift/#what-drift-does-not-compare) by hand.

### When both branches change the same object

Migrations run in filename order among pending files. A database that already applied one branch may see changes in a different order from a fresh installation. Check overlapping edits and the order of added columns, especially for `SELECT *` and `INSERT` without a column list.

If the result depends on order, add a migration after both branches' files that reapplies the merged definition.

```sh
chkit generate --empty --name reapply_events_by_source
```

Copy the object's statements from the branch migrations into the new file and adjust them to the merged definition: the `DROP VIEW IF EXISTS` and `CREATE VIEW IF NOT EXISTS` pair for a view, or the `ALTER TABLE` statements for a table. Keep the `DROP` for a view: on its own, `CREATE VIEW IF NOT EXISTS` does nothing where the view exists. Copy each statement with its `-- operation:` comment line; without it, `chkit migrate --apply` treats a `DROP VIEW` as unmarked destructive SQL and requires `--allow-destructive`.

```sql
-- operation: drop_view key=view:app.events_by_source risk=caution
DROP VIEW IF EXISTS app.events_by_source;

-- operation: create_view key=view:app.events_by_source risk=caution
CREATE VIEW IF NOT EXISTS app.events_by_source AS
SELECT source, count() AS total FROM app.events GROUP BY source;
```

## Examples

**Resolve a conflicted snapshot during a rebase:**

```sh
chkit snapshot rebuild
git diff HEAD -- chkit/meta/snapshot.json
git diff REBASE_HEAD -- chkit/meta/snapshot.json
git add chkit/meta/snapshot.json
git rebase --continue
```

**Resolve a conflicted snapshot during a merge:**

```sh
chkit snapshot rebuild
git diff HEAD -- chkit/meta/snapshot.json
git diff MERGE_HEAD -- chkit/meta/snapshot.json
git add chkit/meta/snapshot.json
git commit --no-edit
```

**Preview a rebuild as JSON:**

```sh
chkit snapshot rebuild --dryrun --json
```

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Snapshot written, already up to date, or dry run |
| 1 | Schema file that does not load (for example with conflict markers), validation error, usage error (missing or unknown subcommand, `--table`), or config error |

## JSON output

### Rebuild

```json
{
  "command": "snapshot",
  "schemaVersion": 1,
  "subcommand": "rebuild",
  "mode": "write",
  "snapshotFile": "/repo/chkit/meta/snapshot.json",
  "written": true,
  "definitionCount": 16,
  "previous": {
    "status": "parsed",
    "added": ["table:app.users", "view:app.users_daily"],
    "removed": [],
    "changed": ["view:app.events_by_source"]
  }
}
```

`mode` is `plan` with `--dryrun`, which never writes. `written` is `false` when the existing snapshot already matches. `previous.status` is one of:

| Status | Meaning | Extra fields |
|--------|---------|--------------|
| `missing` | No `snapshot.json` existed | none |
| `parsed` | Compared with the existing snapshot | `added`, `removed`, `changed` |
| `conflicted` | The file had unresolved merge conflict markers; not compared | none |
| `unreadable` | The file was empty, invalid JSON, or not a chkit snapshot; not compared | `reason`: `empty`, `invalid_json`, or `invalid_shape` |

### Validation error

```json
{
  "command": "snapshot",
  "schemaVersion": 1,
  "error": "validation_failed",
  "issues": [{ "code": "...", "message": "..." }]
}
```

## Related commands

- [The migration workflow](/guides/migration-workflow/#working-on-parallel-branches) — the flow for schema changes on parallel branches
- [`chkit generate`](/cli/generate/) — create a migration and update the snapshot
- [`chkit drift`](/cli/drift/) — compare the snapshot with a database where every migration is applied
