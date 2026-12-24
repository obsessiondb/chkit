---
"chkit": patch
---

`chkit generate` preserves quoted whitespace in `partitionBy` and avoids rebuilding a table when `pull` changes only redundant parentheses around the whole key, spacing around punctuation, the `tuple` spelling of a multi-column key or the spelling of a string or the quoting of an ordinary column name. `drift` and `check` also recognize equivalent escapes such as `\x09` and `\t` without the server formatter.

- Breaking: If a previous snapshot collapsed partition whitespace, review the old and new expressions and explicitly choose which bytes to keep before generating or rebuilding the snapshot. Replace any unpaired UTF-16 surrogates in `partitionBy` with valid Unicode or explicit byte escapes.
