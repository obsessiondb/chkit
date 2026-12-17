---
"chkit": patch
---

chkit reads a no-break space, a zero-width space and the other Unicode spaces ClickHouse accepts as spaces, so `chkit migrate` no longer runs a `DROP` with one between its keywords without asking. A partly applied migration with one of them in a statement that already ran now stops with `statement_split_changed`; finish it with the release that started it.
