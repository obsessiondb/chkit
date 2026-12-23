---
"@chkit/core": patch
"@chkit/plugin-codegen": patch
---

TypeScript tables now accept `as` for one initial load with explicit columns or live inference via `columns: 'infer'`.

**Breaking:** If you use `emitMigrations`, run `chkit codegen` before `chkit codegen --check` to refresh the runner, even without an initial load.
