---
"chkit": patch
---

`chkit check` no longer runs a view's `IN` subqueries, and so no slow or paid function in them, unless they are inside a scalar or `EXISTS` subquery or the view's own `SETTINGS` ask for it.
