---
"@chkit/core": patch
"chkit": patch
---

Declare a MergeTree sampling key with `sampleBy` in TypeScript and change or remove it in place. Pull preserves the key and drift reports missing, changed or undeclared keys.

- Breaking: By default, `chkit check` now fails on undeclared live sampling keys. Add `sampleBy` to those tables, then generate and apply the migration. Projects sharing snapshots with chkit-py must keep `sampleBy` out of the shared snapshot.
