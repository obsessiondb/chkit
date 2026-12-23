---
"chkit": patch
---

`chkit migrate` now warns when pending manual SQL may cause schema drift. Previews and apply results include the file and statement number, also available in `--json` as `schemaWarnings`.
