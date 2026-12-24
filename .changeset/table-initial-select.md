---
"@chkit/core": patch
"@chkit/plugin-codegen": patch
---

TypeScript tables now accept `as` for one initial load with explicit columns or live inference via `columns: 'infer'`. Inferred loads honor trailing `SETTINGS` even after implicit table and column aliases.

- Breaking: if you use `emitMigrations`, run `chkit codegen` before `chkit codegen --check` to refresh the runner, even without initial loads or creation mode changes.
