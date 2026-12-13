# @chkit/plugin-sync

## 0.2.0-beta.21

### Patch Changes

- d39eaaf: Set `logger` in `clickhouse.config.ts` for `chkit sync run` or pass it to `runIngestion` to collect structured Sync records, including messages from `context.logger` in readers. `@chkit/core` exports the `Logger` interface and the `withLogFields` helper for attaching context.
- Updated dependencies: `@chkit/core@0.2.0-beta.21`, `@chkit/clickhouse@0.2.0-beta.21`

## 0.2.0-beta.20

### Patch Changes

- Updated dependencies: `@chkit/clickhouse@0.2.0-beta.20`, `@chkit/core@0.2.0-beta.20`

## 0.2.0-beta.19

### Patch Changes

- 99f3950: Install `@chkit/plugin-sync`, register `sync()`, and use `chkit sync` or `chkit plugin sync` with your existing checkpoints. The deprecated `@chkit/plugin-ingest` package, `ingest()` registration, and CLI commands remain available during the transition.
- Updated dependencies: `@chkit/core@0.2.0-beta.19`, `@chkit/clickhouse@0.2.0-beta.19`
