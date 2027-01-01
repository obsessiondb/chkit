---
"chkit": patch
---

`chkit check` no longer gives a wrong verdict on views because of the row limits or other settings of the user who runs it: it lifts them, or lists the view as not checked. It also checks views for users with the old analyzer, and finds a broken join in a view whose subquery it has to run in full.
