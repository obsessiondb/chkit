---
"chkit": patch
---

`generate` now refuses settings keys that aren’t plain or dotted setting names and explains how to fix them in the schema or snapshot. Previously, it wrote those keys into SQL as given.
