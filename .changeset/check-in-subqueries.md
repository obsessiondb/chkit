---
"chkit": patch
---

`chkit check` no longer runs a view's `IN` subqueries, so a slow or paid function in one is not called.
