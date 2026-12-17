---
"chkit": patch
---

chkit reads a no-break space, a zero-width space and the other Unicode spaces ClickHouse accepts as spaces. `chkit migrate` no longer runs a `DROP` with one between its keywords without asking.
