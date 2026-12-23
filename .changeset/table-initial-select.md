---
"@chkit/core": patch
---

TypeScript tables now accept `as` to load rows once at creation. Declare columns offline or set `columns: 'infer'` to have `generate` describe the query in ClickHouse.
