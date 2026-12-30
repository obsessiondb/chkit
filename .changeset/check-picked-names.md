---
"chkit": patch
---

`chkit check` no longer reports a working view as broken when a subquery picks the table that `merge()` reads or an aggregate function by name, or when a row or byte limit of the user who runs `check` stops a subquery. If an admin has capped that limit, the view is listed as not checked, which still fails the check.
