---
"@chkit/plugin-sync": patch
---

Write Sync readers with Effect, typed checkpoint schemas, and explicit request replay policies. Use `checkpoint(state)` to wait for the covering rows and checkpoint to be confirmed before continuing the reader.

- Breaking: requests nested within one generator `context.attempt` or `paginate` call must run sequentially and be awaited before the attempt ends.
