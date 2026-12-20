# @chkit/ui

Start a local ClickHouse SQL workbench with Bun.
Once published to npm, the standalone command works outside a project.

```sh
bunx @chkit/ui --port 4173
```

Open the printed loopback URL. Omit the port for a free one. The
[chkit CLI](https://www.npmjs.com/package/chkit) runs the same server with
`chkit ui`. Stop it with Ctrl+C and close or reload the page to clear the session.

The browser sends credentials and SQL directly to ClickHouse. Use a scoped
account and HTTPS for remote endpoints. Allow the printed origin through
CORS. Saved SQL is plain text in browser storage for this origin. Reuse the
same port and browser profile to access it. Keep secrets out of saved SQL.

See the [Workbench guide](https://chkit.obsessiondb.com/cli/ui/) for
connection settings, limits, and export behavior.
