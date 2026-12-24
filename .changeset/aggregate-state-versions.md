---
"chkit": patch
"@chkit/plugin-pull": patch
---

`drift` and `check` recognize ClickHouse’s default aggregate state versions and still report version changes. `pull` preserves version zero for states such as `uniq` and `sumMap` that could otherwise change format on replay.
