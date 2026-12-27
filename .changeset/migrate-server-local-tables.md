---
"chkit": patch
---

`chkit migrate --apply` no longer gets stuck on ObsessionDB when it creates or changes a `Memory` table, which only one server keeps: it names that server and continues. A migration that is already stuck finishes when you run it again.
