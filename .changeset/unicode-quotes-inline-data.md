---
"chkit": patch
---

chkit reads `‘…’` and `“…”` as ClickHouse does, ignores an invisible space after the last `;` or inside an expression, and `chkit migrate --retry` notices an edit to the inline data of an `INSERT` that uses `input()` or a table named like a keyword (`db.table`). A partly applied migration where a statement with those quotes or that inline data already ran now stops with `statement_split_changed`; finish it with the release that started it.
