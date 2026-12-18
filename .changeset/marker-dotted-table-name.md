---
"chkit": patch
---

`chkit migrate` asks for approval when the `-- operation:` marker of a `DROP` names a table in a database (`db.name`) but the statement drops a table whose own name is `` `db.name` ``, and lists that table in quotes.
