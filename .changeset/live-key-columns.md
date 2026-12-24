---
"chkit": patch
"@chkit/plugin-pull": patch
---

`pull`, `drift` and `check` distinguish columns named `true`, `false`, `inf`, `infinity` or `nan` from constants in MergeTree keys. If ClickHouse omits quotes and a repeated name is ambiguous, `pull` stops before replacing the schema file.
