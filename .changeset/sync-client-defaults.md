---
"@chkit/plugin-sync": patch
---

Use `Sync.client` to validate configuration on the first read and share a typed Effect client across streams for one pipeline run. Full readers can now use `EffectReadContext<RawRow>` without specifying selection or state.
