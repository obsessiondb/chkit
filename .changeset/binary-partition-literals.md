---
"chkit": patch
"@chkit/plugin-pull": patch
---

`pull` preserves invalid UTF-8 bytes in table definitions, views and dictionaries as `\xHH` escapes, and `drift` and `check` distinguish them from the Unicode replacement character. On ClickHouse 24.3 and 25.3, `drift` and `check` also report changes inside a view’s scalar subqueries that they previously missed.
