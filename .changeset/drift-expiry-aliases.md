---
"chkit": patch
---

`chkit drift` and `chkit check` no longer report drift when ClickHouse omits `DELETE` from a TTL expiry rule, including one in a list of rules, or stores a column type alias such as `BIGINT` as `Int64`. They also recognize equivalent decimal precision and scale spellings, sized decimals and enum labels that ClickHouse numbers or reorders.
