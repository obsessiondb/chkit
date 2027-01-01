---
"chkit": patch
---

`chkit check --only-views` now fails when the user may not read a view, and `chkit check` reports a view that a table has replaced as broken.

- Breaking: `chkit check --only-views` now exits 1 with `views_not_checked` when a view is listed as `access_denied`. Give the user who runs it the grant, or the right to change the setting, that the error names.
