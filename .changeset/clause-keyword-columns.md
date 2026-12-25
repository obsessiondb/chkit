---
"chkit": patch
---

`pull`, `drift` and `check` read the keys, TTL and settings of tables whose columns are named after a clause, such as `ORDER BY settings` or `PARTITION BY ttl`.

- Breaking: If an older pull saved such a table with a missing or cut-off key, review a fresh pull and run [`chkit snapshot rebuild`](https://chkit.obsessiondb.com/cli/snapshot/) before generating. Generating first plans a table recreation.
