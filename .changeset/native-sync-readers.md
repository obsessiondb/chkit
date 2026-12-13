---
"@chkit/plugin-sync": patch
---

Write Sync readers with Effect, typed checkpoint schemas, and explicit request replay policies. Use `checkpoint(state)` to wait for the covering rows and checkpoint to be confirmed before continuing the reader.
