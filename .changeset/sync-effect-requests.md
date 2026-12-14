---
"@chkit/plugin-sync": patch
---

Use `Sync.requestEffect` with Effect HTTP clients, map Promise failures with `Sync.request`, and handle local validation failures as `PublicationError`. Sync limits non-repeatable and grouped native requests to one send without following redirects, and redacts provider bodies, URL paths and pagination cursors in native and generator diagnostics.
