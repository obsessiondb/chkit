---
"chkit": patch
---

`chkit migrate` lists and asks about each destructive statement once, under its own name. A `-- operation:` marker left over from a commented-out or moved statement no longer repeats, renames or hides the next `DROP`.
