---
"chkit": patch
---

`chkit drift` and `chkit check` no longer report drift when ClickHouse omits `DELETE` from a single TTL expiry rule or stores a column type alias such as `BIGINT` as `Int64`. They also recognize the stored forms of sized decimals and `Enum` types with explicit decimal integer values.
