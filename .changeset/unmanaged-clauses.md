---
"chkit": patch
"@chkit/plugin-pull": patch
---

`drift`, `check` and `pull` report live clauses that the schema has no field for, such as column `TTL`, `STATISTICS` and `SETTINGS`, and `migrate` warns before a migration recreates a table or view without them. These warnings never fail `check`.
