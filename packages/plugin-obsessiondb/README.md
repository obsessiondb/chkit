# @chkit/plugin-obsessiondb

[ObsessionDB](https://obsessiondb.com) companion plugin for chkit. This plugin is designed for [ObsessionDB](https://obsessiondb.com) users who also need to target regular ClickHouse instances (e.g. local development, self-hosted staging).

Part of the [chkit](https://github.com/obsessiondb/chkit) monorepo. This plugin extends the [`chkit`](https://www.npmjs.com/package/chkit) CLI so one set of schema files works against both ObsessionDB and regular ClickHouse.

## Features

The plugin adjusts `storage_policy` for the configured host and checks for unsupported Distributed tables.

## Why

A storage policy available on ObsessionDB may be missing from a local ClickHouse server. Use the plugin when sharing definitions between these targets.

## Install

```bash
bun add -d @chkit/plugin-obsessiondb
```

Install the same version as `chkit`.

## Usage

Register the plugin in your config:

```ts
// clickhouse.config.ts
import { defineConfig } from '@chkit/core'
import { obsessiondb } from '@chkit/plugin-obsessiondb'

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (value === undefined || (name !== 'CLICKHOUSE_PASSWORD' && value.trim() === '')) {
    throw new Error(`Set ${name} before connecting to ClickHouse.`)
  }
  return value
}

export default defineConfig({
  schema: './src/db/schema/**/*.ts',
  outDir: './chkit',
  plugins: [obsessiondb()],
  clickhouse: {
    url: requiredEnv('CLICKHOUSE_URL'),
    username: requiredEnv('CLICKHOUSE_USER'),
    password: requiredEnv('CLICKHOUSE_PASSWORD'),
    database: requiredEnv('CLICKHOUSE_DB'),
  },
})
```

Set the four `CLICKHOUSE_*` variables above. Only the password may be empty.

## How it works

Use the same [host override](https://chkit.obsessiondb.com/obsessiondb/engine-rewriting/#cli-flag-overrides) for `generate` and `snapshot rebuild`. Applying a migration uses the SQL already written.

### Examples

```bash
# Auto-detect based on clickhouse.url (default behavior)
bunx chkit generate

# Strip storage_policy even when targeting ObsessionDB
bunx chkit generate --no-shared-engines

# Keep it for an ObsessionDB service behind a custom domain
bunx chkit generate --force-shared-engines
bunx chkit snapshot rebuild --force-shared-engines
```

### What gets rewritten

See the [engine and settings table](https://chkit.obsessiondb.com/obsessiondb/engine-rewriting/#what-gets-rewritten) for each target.

## Documentation

See the [chkit documentation](https://chkit.obsessiondb.com).

## License

[MIT](../../LICENSE)
