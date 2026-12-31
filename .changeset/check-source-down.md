---
"chkit": patch
---

When an external source of a view, such as PostgreSQL, MongoDB or a remote ClickHouse server, is down, `chkit check` lists the view as not checked instead of broken. When the source rejects its login, the message no longer blames chkit's own user and password. The check still fails.
