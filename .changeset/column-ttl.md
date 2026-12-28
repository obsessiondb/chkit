---
"@chkit/core": patch
"chkit": patch
---

Declare a column TTL with `ttl` in TypeScript to reset single values and keep the row, and change or remove it in place. Pull preserves it and drift reports missing, changed or undeclared column TTLs.

- Breaking: By default, `chkit check` now fails on undeclared live column TTLs. Add `ttl` to those columns, then generate and apply the migration. Projects sharing snapshots with chkit-py must keep column `ttl` out of the shared snapshot.
