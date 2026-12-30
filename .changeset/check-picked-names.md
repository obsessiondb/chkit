---
"chkit": patch
---

`chkit check` no longer reports a working view as broken when a subquery picks the table that `merge()` reads or an aggregate function by name.
