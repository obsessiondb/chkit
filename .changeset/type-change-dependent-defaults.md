---
"chkit": patch
---

`generate` changes a column's type and the changed `DEFAULT`, `MATERIALIZED` or `ALIAS` expressions that read it in one `ALTER`, so `migrate` no longer fails with code 43 when an expression accepts only the old or only the new type.
