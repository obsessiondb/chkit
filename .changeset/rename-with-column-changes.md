---
"chkit": patch
---

`generate` now plans every other change to a renamed column, such as its type, default, codec or comment, instead of only the rename.

- Breaking: If `drift` reports `changed_column` for a column you renamed with an earlier version, add the missing `MODIFY COLUMN` yourself in a `chkit generate --empty` migration. If the change removed something, use `MODIFY COLUMN ... REMOVE DEFAULT`, `REMOVE MATERIALIZED`, `REMOVE CODEC` or `REMOVE COMMENT`.
