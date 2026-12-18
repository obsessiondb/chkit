---
"chkit": patch
"create-chkit": patch
"@chkit/core": patch
"@chkit/plugin-backfill": patch
"@chkit/plugin-obsessiondb": patch
---

chkit no longer uses the ObsessionDB console, which shuts down on 1 January 2027: every command runs its SQL through the `clickhouse` block of the config, and backfills always run locally. A saved login or service selection is ignored, with a warning that names the files to delete and the server the `clickhouse` block points at.

- Breaking: set the `clickhouse` block (URL, user, password, database) for each ObsessionDB service, and list `obsessiondb()` in `plugins` if the config relied on the saved login to register it. `chkit obsessiondb login`, `signup`, `logout`, `whoami` and `service`, and the `--service` flag, are removed.
- Breaking: update `chkit` and every `@chkit/*` package together; chkit refuses to load `@chkit/plugin-obsessiondb` on another version than its own.
- Breaking: run `chkit status` before the first `chkit migrate --apply` after upgrading. If it lists migrations you already applied as pending, the connection is on another database than the one that holds the migration journal, and applying would run them again.
- Breaking: `chkit plugin backfill submit` and `list`, `--job-id` and `--service-slug` are removed; run a plan with `chkit plugin backfill run`. `--local` still works and prints a deprecation notice. `chkit check` can no longer confirm a plan that was submitted to the console: it fails on one that was never confirmed until you set `"status": "completed"` in its marker or run the plan.
- Breaking: `chkit init` and `create-chkit` no longer ask how to connect; `--connect`, `--email`, `--code` and `--org-name` are removed.
- Breaking: the console helpers are no longer exported: `loadCredentials`, `resolveBaseUrl`, `createJobsClient`, `runOnboarding`, `CONNECT_CHOICES` and the service helpers of `@chkit/plugin-obsessiondb`, the submission helpers of `@chkit/plugin-backfill/sdk`, and `SYNTHESIZED_CONFIG_PATH` and `isSynthesizedConfigPath` of `@chkit/core`.
