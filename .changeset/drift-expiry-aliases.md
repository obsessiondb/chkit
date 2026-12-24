---
"chkit": patch
---

`chkit drift` and `chkit check` no longer report drift when ClickHouse omits `DELETE` from a single TTL expiry rule or stores a column type alias such as `BIGINT` as `Int64`. They also recognize equivalent decimal precision and scale spellings, sized decimals and enum labels that ClickHouse numbers or reorders.
