# @chkit/plugin-sync

`@chkit/plugin-sync` implements **chkit Sync (beta)**, the optional TypeScript layer for syncing business application data into ClickHouse. Define and migrate destination tables with [chkit](https://www.npmjs.com/package/chkit), then add readers to load them. Use an external scheduler for repeated runs.

Write readers with [Effect or async generators](https://chkit.obsessiondb.com/api-sync/readers/). The native API lives at `@chkit/plugin-sync/effect` and uses the optional Effect peer.

Retries can reread rows. The default `simpleLoader()` delivers at least once. For immutable keys on a single server, review the [staged loader requirements and recovery steps](https://chkit.obsessiondb.com/api-sync/loading/#opt-into-staged-deduplication) before opting in.

When upgrading readers, use `page.items` from `paginate()` and [map checkpoint metadata explicitly](https://chkit.obsessiondb.com/api-sync/readers/#pages-and-checkpoint-metadata).

```ts
import { defineConfig } from '@chkit/core'
import { sync } from '@chkit/plugin-sync'

export default defineConfig({
  entry: './src/chkit.ts',
  plugins: [sync()],
  clickhouse: { url: process.env.CLICKHOUSE_URL ?? '' },
})
```

```sh
chkit sync run --tag schedule:1h
```

Diagnose the journal or preview recovery with these commands.

```sh
chkit sync doctor --tag stream:helpdesk.tickets
chkit sync repair --tag stream:helpdesk.tickets
```

For a damaged journal, stop all writers before applying a [reviewed repair plan](https://chkit.obsessiondb.com/api-sync/operations/#review-and-materialize-journal-recovery). Configure the replacement journal before restarting writers.

Documentation: [chkit Sync (beta)](https://chkit.obsessiondb.com/sync/)

For raw storage, typed rows, and where to map fields, see [Destinations and transformations](https://chkit.obsessiondb.com/api-sync/destinations/).

Install the source-authoring skill for a coding agent:

```sh
npx skills add obsessiondb/chkit --skill chkit-ingestion
```
