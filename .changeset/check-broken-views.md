---
"chkit": patch
---

`chkit check` now tests the views and materialized views in the snapshot against the live server and fails if one is broken, for example after a migration removes a column it reads. Run `chkit check --only-views` after a deploy to perform just this check.

- Breaking: By default, `chkit check` now fails on views that were already broken. Fix or drop them, or set `check.failOnBrokenViews: false` and run without `--strict`.
