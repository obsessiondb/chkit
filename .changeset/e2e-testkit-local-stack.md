---
"@chkit/clickhouse": patch
---

`@chkit/clickhouse/e2e-testkit`: `getRequiredEnv` is now `getLiveEnv`. It targets the local test stack (`http://localhost:8123`, the repository's `test/infra` Docker Compose stack) unless `CHKIT_E2E_TARGET=obsessiondb` is set; then it reads `CLICKHOUSE_*`.
