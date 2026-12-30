---
"chkit": patch
---

`chkit check` now also fails when the target of a materialized view cannot store the type of an output column, for example after a source column became an `Array` while the target column is still a `UInt64`.

- Breaking: `chkit check` can now fail on a materialized view whose inserts or refreshes were already failing. In your schema, change the target column's type or convert the output in the view's query, then generate and apply the migration. To skip this check, set `check.failOnBrokenViews: false` and run without `--strict`.
