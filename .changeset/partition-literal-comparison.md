---
"chkit": patch
---

`chkit generate` preserves quoted whitespace in `partitionBy` and no longer plans a table rebuild when a pull changes only a literal escape such as `\x09` to `\t`. `drift` and `check` also recognize equivalent escapes without the server formatter.

- Breaking: If a previous snapshot collapsed partition whitespace, review the old and new expressions and explicitly choose which bytes to keep before generating or rebuilding the snapshot.
