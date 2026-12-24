---
"chkit": patch
---

`chkit generate` now rejects renames that would silently omit a replacement table or dictionary, including a table's initial `SELECT`. Apply the rename first, then remove the rename hint and generate the replacement or rebuild separately.
