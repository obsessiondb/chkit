---
"chkit": patch
---

`chkit check` can name every view and materialized view that no longer works, for example after a migration removed a column it reads. Turn it on with `check.failOnBrokenViews`, or run only this check after a deploy with `chkit check --only-views`.
