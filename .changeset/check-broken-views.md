---
"chkit": patch
---

`chkit check` now tests the views and materialized views in the snapshot against the live server and fails if one is broken, for example after a migration removes a column it reads. Run `chkit check --only-views` after a deploy to perform just this check.

- Breaking: By default, `chkit check` now fails on views that were already broken, and on materialized views that output a column their target lacks, such as a `SELECT *` whose source gained a column, even though inserts still work. In your schema, fix the query (name the columns instead of `*`), add the column to the target or remove the view, then generate and apply the migration. To skip this check, set `check.failOnBrokenViews: false` and run without `--strict`.
