---
"chkit": patch
"@chkit/plugin-pull": patch
---

`pull` preserves invalid UTF-8 bytes in table definitions, views and dictionaries as `\xHH` escapes, and `drift` and `check` distinguish them from the Unicode replacement character.
