---
"chkit": patch
---

`chkit check` now also finds broken views with parameters, such as `WHERE id = {id:UInt64}`, when no value of the parameters could make the view work. On ClickHouse 26.12, it no longer reports a working view as broken when that view passes its parameter on to another one.

- Breaking: `chkit check` can now fail on a view with parameters that was already broken. In your schema, fix the view's query or remove the view, then generate and apply the migration. To skip this check, set `check.failOnBrokenViews: false` and run without `--strict`.
