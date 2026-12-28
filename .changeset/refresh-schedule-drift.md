---
"chkit": patch
"@chkit/plugin-pull": patch
---

`drift` and `check` report a materialized view whose live `REFRESH` schedule differs from the declared one (`refresh_mismatch`). `pull` no longer copies the `SETTINGS` of a refreshable view's query into its `refresh.settings`.
