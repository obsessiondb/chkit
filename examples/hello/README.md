# Hello chkit example

Two MergeTree tables, `users` and `events`, and one migration that creates them. No dataset load.

## Scaffold

```bash
bun create chkit@latest my-chkit-app --example hello
cd my-chkit-app
```

`clickbench` stays available for the full public dataset:

```bash
bun create chkit@latest my-chkit-app --example clickbench
```

## Or clone this folder

```bash
cd examples/hello
bun install
```

## Connect

Point the project at your database, an ObsessionDB service or a local ClickHouse. Without these variables the config uses `http://localhost:8123` and the `default` user:

```bash
export CLICKHOUSE_URL=https://<your-service-host>
export CLICKHOUSE_USER=<user>
export CLICKHOUSE_PASSWORD=<password>
```

## Migrate

```bash
bun run migrate
```

## Confirm

```bash
bunx chkit query "SELECT name FROM system.tables WHERE database = 'default' AND name IN ('users', 'events') ORDER BY name"
```

Both tables come back:

```
name
────
events
users
```

Stop there. The tables are empty.

## Schema

`src/db/schema/hello.ts` defines both tables. `chkit/migrations/20260928082853_create_hello_schema.sql` creates them.

## Query

`src/db/queries.ts` defines `userEvents`, a typed query over `events`:

```ts
const rows = await userEvents({ userId: 1 }) // { name: string; n: number }[]
```

See [Queries](https://chkit.obsessiondb.com/schema/queries/).

## Dependency security

This example pins published chkit packages. Those releases still depend on vulnerable `@orpc/client` and `@orpc/contract` versions. The `overrides` in `package.json` replace them with `1.15.4`, including when this folder is copied out of the monorepo.
