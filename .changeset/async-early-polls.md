---
"chkit": patch
---

`chkit migrate --apply` now also checks an async statement 0.25, 1 and 2.5 seconds after it starts, not only every 5 seconds. A short statement ends sooner when the server writes its `system.query_log` often; by default that takes up to 7.5 seconds.
