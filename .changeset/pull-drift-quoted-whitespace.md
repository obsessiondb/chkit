---
"chkit": patch
"@chkit/plugin-pull": patch
---

`pull` and `drift` now preserve whitespace inside quoted names and literals in view queries and table expressions, including both forms of projection. Replaying older migrations can still restore the collapsed spacing.

- Breaking: If an older pull lost spacing and every target is already correct, [review a fresh pull](https://chkit.obsessiondb.com/plugins/pull/#repair-whitespace-after-an-older-pull) and run `chkit snapshot rebuild`. Generating a migration can drop a table.
