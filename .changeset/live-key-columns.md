---
"chkit": patch
"@chkit/plugin-pull": patch
---

`pull`, `drift` and `check` distinguish columns named `true`, `false`, `inf`, `infinity` or `nan` from constants in MergeTree keys. For ambiguous repeated names, `pull` leaves the schema file intact, `drift` warns and continues, and `check` fails by default.
