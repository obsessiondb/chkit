# create-chkit

Scaffold a new [chkit](https://www.npmjs.com/package/chkit) project from an example.

## Usage

```sh
bun create chkit@latest
# or
npm create chkit@latest
# or
pnpm create chkit@latest
# or
yarn create chkit
```

Pick an example by name. Without `--example`, the prompt preselects `hello`:

```sh
bun create chkit@latest my-app --example hello
```

## Options

| Flag | Description |
| --- | --- |
| `[project-directory]` | Target directory. Prompted if omitted. |
| `-e, --example <name>` | Example to scaffold. Bare name (`hello`, `clickbench`) or full GitHub URL. Prompted with the list of bundled examples if omitted, with `hello` preselected. |
| `-m, --package-manager <pm>` | `npm`, `pnpm`, `yarn`, or `bun`. Auto-detected from the invoking package manager. |
| `--skip-install` | Skip installing dependencies after scaffolding. |
| `--skip-onboarding` | No effect: `create-chkit` never asks for a database connection. Kept so existing scripts keep working. |
| `-v, --version` | Print version. |
| `-h, --help` | Print help. |

## Examples

| Name | Description |
| --- | --- |
| `hello` | Preselected. Two small tables (`users`, `events`) and one migration. No dataset load. Set `CLICKHOUSE_URL`, `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD` for ObsessionDB or ClickHouse. |
| `clickbench` | Full ClickBench schema and dataset load against ObsessionDB or ClickHouse. |

See [Getting started](https://chkit.obsessiondb.com/getting-started/).
