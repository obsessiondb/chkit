---
"chkit": patch
"@chkit/plugin-pull": patch
---

`drift` and `check` recognize the server’s default `uniq` state version and still report version changes. `pull` preserves version zero for `uniq` and its combinators when a replay would otherwise switch to version one.
