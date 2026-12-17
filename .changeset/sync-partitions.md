---
"@chkit/plugin-sync": patch
---

Run native Sync readers in bounded partitions with independent checkpoints, shared provider request limits, and optional shared Effect services. Select keys with `--partition` and optionally pass a stable batch ID to `emit(rows, { id })` before advancing the cursor with `checkpoint(state)`.
