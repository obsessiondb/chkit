---
"chkit": patch
"@chkit/plugin-pull": patch
---

`drift`, `check` and `pull` report live clauses that the schema has no field for, such as column `STATISTICS` and `SETTINGS`, and `migrate` warns before a migration drops them. These warnings never fail `check`.
