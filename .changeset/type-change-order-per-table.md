---
"chkit": patch
---

When `generate` has to break a temporary default cycle in one table, it no longer automatically gives up the column type-change order of the migration's other tables, which could make `migrate` fail with code 43.
