---
"chkit": patch
---

TypeScript schemas preserve quoted whitespace in sampling keys, constraints, skip indexes, projections, dictionary sources and dictionary layouts, and keep tables and views when a pull respells supported literal escapes. Generation keeps views, projections, skip indexes and constraints when a pull changes `flag = TRUE` to `flag = true`, distinguishes quoted columns from literals in key expressions and warns before writing redacted dictionary credentials.

- Breaking: If a snapshot may have lost whitespace in a constraint, dictionary source or layout, [keep the stored value or encode the intended value explicitly](https://chkit.obsessiondb.com/cli/generate/#constraints-and-dictionary-sources-after-upgrading) before generating or rebuilding the snapshot.
