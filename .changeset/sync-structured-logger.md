---
"@chkit/plugin-sync": patch
"@chkit/core": patch
---

Set `logger` in `clickhouse.config.ts` for `chkit sync run` or pass it to `runIngestion` to collect structured Sync records, including messages from `context.logger` in readers. `@chkit/core` exports the `Logger` interface and the `withLogFields` helper for attaching context.
