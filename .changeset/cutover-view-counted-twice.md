---
"chkit": patch
---

A cutover no longer makes a materialized view count an `INSERT` twice that was running when the tables were swapped. If you have a generated cutover that is not applied yet, generate it again to get the fix.
