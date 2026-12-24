---
"chkit": patch
"@chkit/plugin-pull": patch
---

`pull` preserves invalid UTF-8 bytes in table keys and view queries as `\xHH` escapes, and `drift` and `check` distinguish them from the Unicode replacement character.
