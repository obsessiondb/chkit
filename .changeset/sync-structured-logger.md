---
"@chkit/plugin-sync": patch
---

Set `logger` in ChKit config or when calling `runIngestion` to receive structured Sync logs with run and stream context. Stream readers can write to the same logger through `context.logger`.
