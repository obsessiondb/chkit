---
"chkit": patch
"@chkit/clickhouse": patch
---

`chkit check` tries a view again, for about two minutes at most, when a temporary server condition such as a memory limit stopped it, and no longer passes a view whose join could not be checked for that reason.
