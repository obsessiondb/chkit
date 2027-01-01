# @chkit/plugin-tinybird

## 0.2.0-beta.30

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.30`, `@chkit/clickhouse@0.2.0-beta.30`, `@chkit/plugin-pull@0.2.0-beta.30`

## 0.2.0-beta.29

### Patch Changes

- Updated dependencies: `@chkit/clickhouse@0.2.0-beta.29`, `@chkit/plugin-pull@0.2.0-beta.29`, `@chkit/core@0.2.0-beta.29`

## 0.2.0-beta.28

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.28`, `@chkit/plugin-pull@0.2.0-beta.28`, `@chkit/clickhouse@0.2.0-beta.28`

## 0.2.0-beta.27

### Patch Changes

- Updated dependencies: `@chkit/clickhouse@0.2.0-beta.27`, `@chkit/plugin-pull@0.2.0-beta.27`, `@chkit/core@0.2.0-beta.27`

## 0.2.0-beta.26

### Patch Changes

- Updated dependencies: `@chkit/plugin-pull@0.2.0-beta.26`, `@chkit/core@0.2.0-beta.26`, `@chkit/clickhouse@0.2.0-beta.26`

## 0.2.0-beta.25

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.25`, `@chkit/clickhouse@0.2.0-beta.25`, `@chkit/plugin-pull@0.2.0-beta.25`

## 0.2.0-beta.24

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.24`, `@chkit/clickhouse@0.2.0-beta.24`, `@chkit/plugin-pull@0.2.0-beta.24`

## 0.2.0-beta.23

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.23`, `@chkit/clickhouse@0.2.0-beta.23`, `@chkit/plugin-pull@0.2.0-beta.23`

## 0.2.0-beta.22

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.22`, `@chkit/clickhouse@0.2.0-beta.22`, `@chkit/plugin-pull@0.2.0-beta.22`

## 0.2.0-beta.21

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.21`, `@chkit/clickhouse@0.2.0-beta.21`, `@chkit/plugin-pull@0.2.0-beta.21`

## 0.2.0-beta.20

### Patch Changes

- 98f70e3: `chkit plugin tinybird import` now resolves pipe node references inside queries that open with a nested paren, such as `((SELECT …) UNION SELECT …)`, and reports an endpoint as not translated instead of emitting SQL that reads a missing table.
- Updated dependencies: `@chkit/clickhouse@0.2.0-beta.20`, `@chkit/plugin-pull@0.2.0-beta.20`, `@chkit/core@0.2.0-beta.20`

## 0.2.0-beta.19

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.19`, `@chkit/clickhouse@0.2.0-beta.19`, `@chkit/plugin-pull@0.2.0-beta.19`

## 0.2.0-beta.18

### Patch Changes

- Updated dependencies: `@chkit/core@0.2.0-beta.18`, `@chkit/clickhouse@0.2.0-beta.18`, `@chkit/plugin-pull@0.2.0-beta.18`

## 0.2.0-beta.17

### Patch Changes

- acd1af9: Add `@chkit/plugin-tinybird`: `chkit plugin tinybird import` translates a Tinybird project into chkit tables (Kafka datasources with Tinybird's Kafka columns), materialized views, refreshable materialized views (copy pipes) and typed queries (endpoints), and reports every object it cannot translate with the reason.
- Updated dependencies: `@chkit/core@0.2.0-beta.17`, `@chkit/plugin-pull@0.2.0-beta.17`, `@chkit/clickhouse@0.2.0-beta.17`
