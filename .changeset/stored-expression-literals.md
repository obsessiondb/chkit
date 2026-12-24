---
"chkit": patch
---

TypeScript schemas preserve quoted whitespace in constraints, skip indexes, projections and dictionary sources. Preview index and projection replacements with `chkit generate --dryrun`.

- Breaking: If a snapshot may have lost spacing in a constraint or dictionary source, [keep the stored value or encode the intended value explicitly](https://chkit.obsessiondb.com/cli/generate/#constraints-and-dictionary-sources-after-upgrading) before generating or rebuilding the snapshot.
