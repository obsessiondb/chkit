---
"chkit": patch
---

`chkit generate` now preserves existing rows when appending a new column without a default to a compatible MergeTree sorting key with an unchanged primary key.
