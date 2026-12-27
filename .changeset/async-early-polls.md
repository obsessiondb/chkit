---
"chkit": patch
---

`chkit migrate --apply` now also checks an async statement 0.25, 1 and 2.5 seconds after it starts, not only every 5 seconds, so a migration with short async statements finishes sooner.
