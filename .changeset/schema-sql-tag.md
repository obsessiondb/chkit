---
"@chkit/core": patch
"@chkit/plugin-pull": patch
---

Use the `sql` tag to compose schema SQL with escaped literal values and `sql.id` for quoted identifiers. Views and materialized views accept fragments in `as`, and `pull` and `drift` preserve literal whitespace in view queries and table expressions.

- Breaking: If `drift` reports a whitespace mismatch for a previously pulled view or table, pull again to recover the original spacing.
