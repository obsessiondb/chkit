---
"chkit": patch
---

TypeScript schemas preserve quoted whitespace in sampling keys, constraints, skip indexes, projections, dictionary sources and dictionary layouts, and keep tables and views when a pull respells supported literal escapes. Views also tolerate spacing around punctuation, drift checks recognize curly quotes on ClickHouse 24.3, and `chkit generate` warns when a dictionary migration would write a redacted source credential.

- Breaking: If a snapshot may have lost whitespace in a constraint, dictionary source or layout, [keep the stored value or encode the intended value explicitly](https://chkit.obsessiondb.com/cli/generate/#constraints-and-dictionary-sources-after-upgrading) before generating or rebuilding the snapshot.
