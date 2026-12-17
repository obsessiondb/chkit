---
"chkit": patch
---

When the column changes of one table close a temporary default cycle, `generate` still orders the column type changes of the migration's other tables, so `migrate` no longer fails with code 43 on them.
