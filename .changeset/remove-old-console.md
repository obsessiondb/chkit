---
"chkit": patch
"@chkit/plugin-obsessiondb": patch
---

chkit no longer uses the ObsessionDB console, which is being shut down: every command runs its SQL through the `clickhouse` block of the config, and backfills always run locally. A saved login or service selection is ignored, with a warning that names the files to delete.

- Breaking: set the `clickhouse` block (URL, user, password, database) for each ObsessionDB service. `chkit obsessiondb login`, `signup`, `logout`, `whoami` and `service`, and the `--service` flag, are removed.
- Breaking: `chkit plugin backfill submit` and `list`, `--job-id` and `--service-slug` are removed; run a plan with `chkit plugin backfill run`. `--local` still works and prints a deprecation notice.
- Breaking: `chkit init` and `create-chkit` no longer ask how to connect; `--connect`, `--email`, `--code` and `--org-name` are removed.
