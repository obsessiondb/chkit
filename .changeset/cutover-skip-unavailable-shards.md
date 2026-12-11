---
"chkit": patch
---

The first statement of a newly generated cutover uses chkit's strict read settings, with or without a cluster. It checks every replica it targets, bypasses the query cache, and raises an error if a limit would return partial or empty results.
