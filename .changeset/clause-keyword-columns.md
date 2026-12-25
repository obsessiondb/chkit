---
"chkit": patch
---

`pull`, `drift` and `check` read the keys, TTL and settings of tables whose columns are named after a clause, such as `ORDER BY settings` or `PARTITION BY ttl`.

- Breaking: If an older pull saved such a table with a missing or cut-off key, generating after a fresh pull plans to recreate it. Once you confirm that every target already matches the pulled schema, run [`chkit snapshot rebuild`](https://chkit.obsessiondb.com/cli/snapshot/) instead; it records the whole schema as migrated.
