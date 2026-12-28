---
"chkit": patch
---

A cutover no longer makes a materialized view count an `INSERT` twice that was running when the tables were swapped. A cutover you generated earlier but have not started lacks the fix: if it is your latest migration, delete its file, restore `chkit/meta/snapshot.json` from git to its state before it, and run `generate` again.
