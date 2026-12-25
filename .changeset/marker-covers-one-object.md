---
"chkit": patch
---

`chkit migrate` asks for approval when the `-- operation:` marker of a destructive statement has a mistyped risk, or when the statement drops more than the marker names, such as `DROP TABLE a, b`. It lists every table such a `DROP` names.
