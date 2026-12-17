---
"chkit": patch
---

Cutover verification now works for tables with AggregateFunction columns, and on ClickHouse 24.9–25.2 for Nullable columns holding NULLs. It could previously stop a correct copy after the shadow table and mirror were created.
