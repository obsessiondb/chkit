# @chkit/plugin-sync

## 0.2.0-beta.30

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.30`, `@chkit/clickhouse@0.2.0-beta.30`

## 0.2.0-beta.29

### Patch Changes

- Updated dependencies: `@chkit/clickhouse@0.2.0-beta.29`, `@chkit/core@0.2.0-beta.29`

## 0.2.0-beta.28

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.28`, `@chkit/clickhouse@0.2.0-beta.28`

## 0.2.0-beta.27

### Patch Changes

- Updated dependencies: `@chkit/clickhouse@0.2.0-beta.27`, `@chkit/core@0.2.0-beta.27`

## 0.2.0-beta.26

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.26`, `@chkit/clickhouse@0.2.0-beta.26`

## 0.2.0-beta.25

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.25`, `@chkit/clickhouse@0.2.0-beta.25`

## 0.2.0-beta.24

### Patch Changes

- 7295c0a: Use `Sync.client` to validate configuration on the first read and share a typed Effect client across streams for one pipeline run. Full readers can now use `EffectReadContext<RawRow>` without specifying selection or state.
- Updated dependencies: `@chkit/core@0.2.0-beta.24`, `@chkit/clickhouse@0.2.0-beta.24`

## 0.2.0-beta.23

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.23`, `@chkit/clickhouse@0.2.0-beta.23`

## 0.2.0-beta.22

### Patch Changes

- 39828d8: Write Sync readers with Effect, typed checkpoint schemas and explicit replay policies. Use `Sync.json` and `Sync.forEachPage` to keep extra fields in paginated responses, and `checkpoint(state)` to wait for confirmed publication.

  - Breaking: requests nested within one generator `context.attempt` or `paginate` call must run sequentially and be awaited before the attempt ends.

- 39828d8: Use `Sync.requestEffect` with Effect HTTP clients, map Promise failures with `Sync.request`, and handle local validation failures as `PublicationError`. Sync limits non-repeatable and grouped native requests to one send without following redirects, and redacts provider bodies, URL paths and pagination cursors in native and generator diagnostics.
- 39828d8: Run native Sync readers in bounded partitions with independent checkpoints, shared provider request limits, and optional shared Effect services. Select keys with `--partition` and optionally pass a stable batch ID to `emit(rows, { id })` before advancing the cursor with `checkpoint(state)`.
- Updated dependencies: `@chkit/core@0.2.0-beta.22`, `@chkit/clickhouse@0.2.0-beta.22`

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
