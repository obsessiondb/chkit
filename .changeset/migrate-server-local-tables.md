---
"chkit": patch
---

`chkit migrate --apply` no longer gets stuck on ObsessionDB when it creates or changes a `Memory` table, which only one server keeps. Run a stuck migration again to finish it.
