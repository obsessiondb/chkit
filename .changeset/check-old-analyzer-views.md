---
"chkit": patch
---

`chkit check` no longer reports a working materialized view as broken when its query sets `allow_experimental_analyzer = 0` on ClickHouse before 26.12.
