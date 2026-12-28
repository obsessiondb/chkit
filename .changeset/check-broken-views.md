---
"chkit": patch
---

`chkit check` now tries every view and materialized view on the server and fails when one no longer works, for example after a migration removed a column it reads. After the upgrade it can fail on views that were already broken: fix or drop them, or set `check.failOnBrokenViews: false` and run without `--strict` to switch this off. `chkit check --only-views` runs only this check after a deploy.
