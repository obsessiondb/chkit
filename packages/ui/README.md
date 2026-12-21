# @chkit/ui

Start a local ClickHouse SQL workbench with Bun.
Once published to npm, the standalone command works outside a project.

```sh
bunx @chkit/ui --port 4173
```

Omit the port for a free one. The
[chkit CLI](https://www.npmjs.com/package/chkit) runs the same server with
`chkit ui`. Stop it with Ctrl+C and close or reload the page to clear the session.

With `CLICKHOUSE_URL` or `CLICKHOUSE_HOST` set, the launcher opens a tab
prefilled from that endpoint, `CLICKHOUSE_DB`, `CLICKHOUSE_USER` and
`CLICKHOUSE_PASSWORD`. The URL takes precedence. A bare host uses HTTPS.
Review the target and select **Connect**. Editing the target clears the
password. Open the printed address for manual entry, or restart to prefill again.

After connecting, select **Open SQL Editor** or choose a table in Explorer.
Query, table and schema tabs keep their own work while switching. Run SQL
in separate tabs and use **Cancel** in the tab that owns the query.

The browser sends credentials and SQL directly to ClickHouse. Use a scoped
account and HTTPS for remote endpoints. Allow the printed origin through
CORS. Saved SQL is plain text in browser storage for this origin. Reuse the
same port and browser profile to access it. Keep secrets out of saved SQL.

See the [Workbench guide](https://chkit.obsessiondb.com/cli/ui/) for
connection settings, limits, and export behavior.
