---
"chkit": patch
---

`chkit drift` and `chkit check` no longer report drift when ClickHouse reformats an index-only projection or uses an equivalent escape such as `\t` for `\x09`.
