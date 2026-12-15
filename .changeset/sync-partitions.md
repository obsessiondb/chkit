---
"@chkit/plugin-sync": patch
---

Run native Sync readers in bounded partitions with independent checkpoints, shared provider request limits, and optional shared Effect services. Use `emit(rows)` followed by `checkpoint(state)` for replayable pages, or `commit` for a named interval, and select keys with `--partition`.
