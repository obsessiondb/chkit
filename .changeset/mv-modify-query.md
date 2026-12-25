---
"chkit": patch
---

`generate` changes a materialized view's query in place with `ALTER TABLE ... MODIFY QUERY`, so rows inserted during `migrate` still reach its target. It still recreates the view when the change could fail or read another table, such as when a query omits a database name.
