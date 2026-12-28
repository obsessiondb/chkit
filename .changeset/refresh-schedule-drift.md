---
"chkit": patch
"@chkit/plugin-pull": patch
---

`drift` and `check` report a materialized view whose live `REFRESH` schedule differs from the declared one (`refresh_mismatch`). `pull` no longer copies the `SETTINGS` of a refreshable view's query into its `refresh.settings`.

- Breaking: By default, `chkit check` now fails on these differences. If you pulled a refreshable view with an earlier version, its query's settings may be in `refresh.settings`. Remove them there, keep them in the query, then generate and apply the migration.
