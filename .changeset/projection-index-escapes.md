---
"chkit": patch
"@chkit/plugin-pull": patch
---

`chkit drift` and `chkit check` no longer report drift when ClickHouse reformats an index-only projection or uses an equivalent escape such as `\t` for `\x09`. `chkit pull`, `drift` and `check` now preserve projections and constraints that contain multi-element array literals.
