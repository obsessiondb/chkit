---
"chkit": patch
---

`chkit drift` and `chkit check` no longer report false changes when a parameterized view uses a scalar `WITH` alias in `IN` or `NOT IN` in the same `SELECT`.
