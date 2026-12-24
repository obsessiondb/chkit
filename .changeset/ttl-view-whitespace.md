---
"chkit": patch
---

TypeScript schemas now preserve quoted whitespace in TTLs and view queries, including heredocs. Preview any view replacements after upgrading, since a materialized view can miss inserts while it is being recreated.

- Breaking: If a previous snapshot collapsed the whitespace in a TTL, [review the predicate](https://chkit.obsessiondb.com/cli/generate/#review-ttl-whitespace-after-upgrading) and keep the stored value or explicitly encode the intended value before generating.
