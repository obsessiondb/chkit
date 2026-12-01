---
"chkit": patch
---

`chkit drift` and `chkit check` no longer report a table with a `Nested` column as drifted when ClickHouse stores the column flattened as `n.x` arrays; they compare each leaf and name the leaf that changed.
