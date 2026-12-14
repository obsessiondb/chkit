---
"@chkit/plugin-sync": patch
---

Use `Sync.requestEffect` with Effect HTTP clients or map Promise failures with `Sync.request` while keeping Sync's retry policy. Native readers now report local row and checkpoint validation failures as `PublicationError`.
