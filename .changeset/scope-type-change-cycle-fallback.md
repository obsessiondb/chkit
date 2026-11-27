---
"chkit": patch
"@chkit/core": patch
---

`generate` now keeps column type-change ordering in other tables when a temporary cycle of column expressions forces a table to fall back to its original order (#878).
