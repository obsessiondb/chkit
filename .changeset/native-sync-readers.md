---
"@chkit/plugin-sync": patch
---

Write Sync readers with Effect, typed checkpoint schemas and explicit replay policies. Use `Sync.json` and `Sync.forEachPage` to keep extra fields in paginated responses, and `checkpoint(state)` to wait for confirmed publication.

- Breaking: requests nested within one generator `context.attempt` or `paginate` call must run sequentially and be awaited before the attempt ends.
