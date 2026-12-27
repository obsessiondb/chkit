# chkit

ClickHouse schema management and migration toolkit for TypeScript.

## Project Structure

This is a monorepo managed with Bun workspaces and Turborepo.

### Main Package (Entry Point)

**`chkit`** (`packages/cli`) is the CLI and the primary distribution package. Its README is the main README shown on npm. All other packages exist to support the CLI or extend it via plugins. When users install chkit, they run `bun add -d chkit`.

### Packages

| Package | npm name | Role |
|---------|----------|------|
| `packages/cli` | `chkit` | **CLI binary and main entry point** |
| `packages/core` | `@chkit/core` | Schema DSL, config, diff engine, migration planner |
| `packages/clickhouse` | `@chkit/clickhouse` | ClickHouse client wrapper (internal) |
| `packages/codegen` | `@chkit/codegen` | Migration artifact generator (internal) |
| `packages/plugin-codegen` | `@chkit/plugin-codegen` | Plugin: TypeScript type + Zod schema generation |
| `packages/plugin-pull` | `@chkit/plugin-pull` | Plugin: introspect live ClickHouse into schema files |
| `packages/plugin-tinybird` | `@chkit/plugin-tinybird` | Plugin: import a Tinybird project as a chkit schema and typed queries |
| `packages/plugin-backfill` | `@chkit/plugin-backfill` | Plugin: time-windowed data backfill with checkpoints |
| `packages/plugin-sync` | `@chkit/plugin-sync` | Plugin: scheduled API sync with journaled checkpoints |
| `packages/plugin-ingest` | `@chkit/plugin-ingest` | Compatibility package for Sync |
| `packages/plugin-obsessiondb` | `@chkit/plugin-obsessiondb` | Plugin: ObsessionDB integration; auto-rewrites `Shared` engines for non-ObsessionDB targets |

### Documentation

- Website: https://chkit.obsessiondb.com
- GitHub: https://github.com/obsessiondb/chkit

## Key Conventions

- All packages publish to npm with `homepage: "https://chkit.obsessiondb.com"` and `repository` pointing to the monorepo with the correct `directory`.
- Every package README links to the `chkit` CLI on npm as the entry point and to the documentation website.
- Internal packages (`@chkit/clickhouse`, `@chkit/codegen`) are not meant to be installed directly by users.
- Plugins extend the CLI and are registered in `clickhouse.config.ts` via the `plugins` array.
- Agent skills live in `.agent-skills/`; `.claude/skills` (Claude Code) and `.agents/skills` (Codex) are symlinks to it.
- Load the `pr-creation` skill before you commit, push or open a pull request.

## Examples

The `examples/` directory holds curated starter projects scaffolded by `create-chkit` (`bun create chkit@latest`). The list shown in the interactive prompt is sourced from `examples/manifest.json`, which is bundled into the `create-chkit` package at build time.

**When you add a new example under `examples/<name>/`, you MUST also add an entry to `examples/manifest.json`.** The `verify` job runs `scripts/check-examples-manifest.ts` (via `create-chkit`'s build step), which fails CI if any directory under `examples/` is missing from the manifest, any manifest entry has no matching directory, or the `default` field doesn't match a listed entry.

## CLI Commands

`init`, `generate`, `migrate`, `status`, `drift`, `check`, `snapshot`, `codegen`, `pull`, `plugin`

All commands support `--json` for machine-readable output and `--config <path>` for custom config files.

## Development

```bash
bun install          # install dependencies
bun run build        # build all packages
bun run test         # run all tests
bun run typecheck    # type-check all packages
bun run lint         # lint all packages
```

## Testing

`bun run test` runs every package's tests, unit and e2e together, through Turbo. Each test script that needs ClickHouse first runs `scripts/infra-up.ts` (also `bun run infra:up`), which starts the test stack in `test/infra/docker-compose.yml` (ClickHouse 26.8, the version ObsessionDB is built on, with an embedded Keeper, and a Redpanda Kafka broker) and waits until it is healthy, Keeper included. It recreates a service, data included, whose image or settings changed, or whose bind-mounted files (`test/infra/clickhouse.xml`, `clickhouse-port.xml`) the running container no longer reads as the checkout has them: git replaces a file it changes, which a single-file bind mount does not follow, and the mounts vanish when the checkout that started the stack is deleted. The script is idempotent and takes a lock, so parallel test tasks start the stack once, and a fully cached run starts no Docker. chkit's `test` also depends on its own `build` (`packages/cli/turbo.json`), because its tests run the built Node entry `dist/bin/chkit.js`; so does plugin-backfill's (`packages/plugin-backfill/turbo.json`), whose run-lock tests run its built `dist/` on Node. The stack stays up between runs; `bun run infra:down` removes it. Docker is required. To run a second stack beside it (another worktree), set `CHKIT_TEST_PORT` (default 8123) for `infra:up`, the tests and `infra:down`: ClickHouse then listens on that port in its own Compose project, `chkit-test-<port>`. Pick a port other than 8123 (`CHKIT_TEST_PORT=8123` makes a separate project, `chkit-test-8123`, that fights `chkit-test` for the port) and other than the ports `test/cluster` publishes (8124, 8133-8136).

The Python port (`chkit_python/`, published to PyPI as `chkit-py`) is the private workspace `@chkit/python`. Its Turbo tasks run through [uv](https://docs.astral.sh/uv/), which must be installed: `lint` (ruff), `typecheck` (mypy), `test` (pytest over `tests/` in 16 pytest-xdist workers, because most live tests wait) and `build` (`scripts/build.sh`: sdist + wheel, `twine check`, a smoke test of the wheel). Dependencies are pinned in `chkit_python/uv.lock`; after changing `pyproject.toml` run `uv lock` there. `tests_cluster/` stays opt-in (run it with `uv run --extra dev pytest tests_cluster`). CI installs the uv version pinned in `.github/actions/setup`.

### Test boundaries

A test's file name says where it runs:

| Files | Server | Run by |
| --- | --- | --- |
| `*.test.ts`, `test_*.py` | none | `bun run test` |
| `*.e2e.test.ts`, `test_*_e2e.py` | the local stack | `bun run test` |
| `*.obsessiondb.e2e.test.ts`, `@pytest.mark.obsessiondb` | the local stack, and ObsessionDB | `bun run test`, and `bun run test:obsessiondb` |

`bun run test` always uses the local stack: an inherited `CLICKHOUSE_URL` or `CLICKHOUSE_HOST` does not redirect it. `bun run test:obsessiondb` sets `CHKIT_E2E_TARGET=obsessiondb` and runs only the last group, against the server in `CLICKHOUSE_HOST` or `CLICKHOUSE_URL`, with `CLICKHOUSE_PASSWORD` and optionally `CLICKHOUSE_USER` and `CLICKHOUSE_DB` (e.g. through Doppler). A package needs a `test:obsessiondb` script for its files to run there, and a `test:clickhouse-version` one for [a release](#clickhouse-versions); `verify` fails without them.

A test belongs in the ObsessionDB group only when ObsessionDB can give a result that stock ClickHouse cannot: SharedMergeTree and engine mapping, DDL, journal and lock visibility across the two servers behind one address, mutations and async queries on another server, settings and grants of the managed user, what ALTER and MODIFY QUERY accept (type changes with their defaults, view query edits), and how the server stores SQL that drift compares. Planning, parsing, rendering, CLI output and failure handling give the same result on both, so test those locally. Where chkit and chkit-py send the same statements, one of them runs on ObsessionDB; both do when each has its own client code for the behavior, such as waiting for DDL or taking the migrate lock. A feature ObsessionDB does not support has no test there.

The Sync package's normal `test` includes the staged-loader E2Es and builds their public Node consumers through `packages/plugin-sync/turbo.json`. These destructive failure/recovery fixtures always use disposable local databases and honor `CHKIT_TEST_PORT`.

plugin-backfill's parallel-replicas E2E (`async-backfill-parallel-replicas.e2e.test.ts`, chkit-py `test_backfill_parallel_replicas_e2e.py`) runs chunk INSERTs into a ReplicatedMergeTree target as a user whose settings turn on parallel replicas, through the stack's `parallel_replicas` cluster.

plugin-tinybird's fixture E2E compares imported Tinybird objects with the DDL, copy schedules and endpoint SQL recorded from Tinybird Local in `packages/plugin-tinybird/test/fixtures/`. Tinybird runs on plain ClickHouse. The live parity harness, which builds a Tinybird project on Tinybird Local and compares it with what chkit creates in the same ClickHouse, is opt-in and not in `verify`: `bun run --cwd packages/plugin-tinybird parity -- --project <dir>` (needs the `tinybird-local` container and a built CLI); `--record <file>` re-records a fixture oracle.

Shared ClickHouse test utilities (target env, polling, naming) live in `packages/clickhouse/src/e2e-testkit.ts` and are importable via `@chkit/clickhouse/e2e-testkit`. Their Python port is `chkit_python/tests/e2e_testkit.py`. CLI-specific utilities (runner, diagnostics) live in `packages/cli/src/test/e2e-testkit.ts` which re-exports the shared ones. The Kafka suite is the private workspace `test/kafka` (`@chkit/kafka-e2e`). plugin-backfill's `test` script seeds its chunking fixtures before running.

Key conventions:

- **Never skip** — an unreachable server fails the test; never `test.skip()` or silently pass.
- **State-based polling** — use `waitForTable()`, `waitForView()`, `waitForColumn()` instead of blind retry loops. ObsessionDB DDL is eventually consistent.
- **Unique naming** — every test run uses `createPrefix()` / `createJournalTableName()` with timestamps and random suffixes to avoid collisions.
- **Independent tests** — test files run side by side (`bun test --parallel` in the packages with E2E files; pytest-xdist hands out single tests), so no test may depend on another test's objects or order. Give a scenario that takes minutes its own file, so it runs beside the rest. chkit's slowest files start first, by `packages/cli/test-timings.json`; after adding a slow one, refresh it in `packages/cli` with `bun run test --update-timings`.
- **One live run per behavior** — when chkit and chkit-py plan the same SQL, a fixture in `test/fixtures` that both check proves it, and only chkit runs that SQL live. A port runs its own live tests for its own client code (lock, async queries, retries).
- **Structured diagnostics** — use `formatTestDiagnostic()` for CLI failure messages.

### ClickHouse versions

Pull requests and `main` test one version, the newest LTS, pinned in `test/infra/docker-compose.yml`. Other versions are tested only at a release: preparing a stable release first runs `bun run test:clickhouse-versions`, which runs the ObsessionDB group and the cutover tests on the previous LTS and on the newest stable version, about 2 minutes on 4 vCPU. Both versions are in `scripts/test-clickhouse-versions.sh`; update them when a new LTS comes out. If only `latest` fails, a new ClickHouse release changed something: reproduce it with `bun run test:clickhouse-versions latest`, fix chkit when users would hit it, or else pin the last passing version in the script and open an issue, then prepare the release again.

### CI

Turbo orchestrates; GitHub Actions only checks out, installs and calls one script. Keep it that way: no version matrices and no extra jobs.

**verify** runs on every pull request and push to `main`: `bun run verify`, the same command as locally (workspace deps check, `turbo run typecheck lint test test:release build`, packed deps check). Pull requests also get a non-blocking Fallow report.

`test/infra/clickhouse.xml` configures a one-node `cluster` for the backfill status queries, a `parallel_replicas` cluster whose three replicas are the same server (for `cluster_for_parallel_replicas`), an embedded one-node Keeper with `{shard}`/`{replica}` macros so ReplicatedMergeTree works (a bare `ReplicatedMergeTree` replicates under `/clickhouse/tables/{database}/{table}/{shard}`, so give each table a new name or `DROP` it `SYNC` before creating it again), a short query-log flush interval, and Kafka consumers that read topics from the start. `test/infra/clickhouse-port.xml`, mounted only by Compose, sets the HTTP port from `CHKIT_TEST_PORT`; `scripts/codex-cloud-setup.sh` installs `clickhouse.xml` alone, so its server keeps 8123, and restarts the server to apply it (Keeper starts only on a restart). The replicated clusters in `test/cluster/` remain opt-in.

After **verify** passes on a push to `main`, nightly at 03:00 UTC, or on manual CI dispatch (except prerelease `release/*` branches), **obsessiondb** runs `bun run test:obsessiondb` against the managed test database using the `CLICKHOUSE_HOST`, `CLICKHOUSE_PASSWORD`, and optional `CLICKHOUSE_DB` repository secrets. These runs are serialized because they share the service's two servers. Each package's script runs its tests through `scripts/with-test-database.ts`: they get a database of their own instead of `CLICKHOUSE_DB`, and it is dropped after the tests exit, even when one timed out or its worker died, together with every database and SQL function whose name starts with a `createPrefix` (`create_prefix`) of that run. Build each database and function name from one, and create nothing else outside the run's database. The `test:obsessiondb` task is never cached, because the managed backend changes independently of this repository; the builds it needs are. A failing package doesn't cancel the others (`--continue=dependencies-successful`), so each run reports every failure. It runs 8 chkit files (at most 10 concurrent tests in each) and 8 chkit-py tests at once on purpose: the service's two servers are the limit, and with 16 files and 16 chkit-py tests every test took twice as long and slow ones hit their time limits. chkit's files start in the order of `packages/cli/test-timings.obsessiondb.json`, their times on ObsessionDB; after adding a slow one, estimate its time from the per-test times in the job log and enter it by hand, since `--update-timings` writes the times of whichever server the run used. Docs deployment waits only for **verify**. Stable publishing requires the same serialized suite to pass on the release commit; beta publishing skips it.

After **verify** passes on a same-repository pull request, **deploy** builds and uploads a Cloudflare Pages preview when the PR changes `apps/docs/`, the root package manifest or lockfile, `turbo.json`, or the CI/setup workflow. The preview uses branch `pr-<number>` and has a stable URL at `https://pr-<number>.chkit-docs.pages.dev`, linked in GitHub Deployments and the deploy job summary. Fork and Dependabot PRs do not deploy because they cannot access the Cloudflare repository secrets. Production deployment runs only on pushes to `main`, after **verify** passes.

`.github/workflows/code-review.yml` starts the automatic code review for same-repository pull requests; release preparation dispatches it for the release PR. Fork PRs never start one: GitHub gives them no secrets, so they cannot read `CODE_REVIEW_WEBHOOK_URL`. Never switch this workflow to `pull_request_target`, which does have the secrets.

Local-stack test results are cached by their inputs, in CI through Turbo's remote cache, so verify reruns only the test tasks whose inputs changed. A `test` task's hash covers its package files, the `^build` hashes of its workspace dependencies, `test/infra/**`, `test/fixtures/**`, and `scripts/infra-up.ts`. `CHKIT_TEST_PORT` and `CHKIT_TEST_STACK` (`external` where Docker is missing and the servers already run, as in Codex Cloud) are passed through without being hashed. A test that reads files outside its package must declare them as `inputs`, as `packages/cli`, `registry` and `apps/docs` do in their `turbo.json`. Fork PRs get no `TURBO_TOKEN`, so they run everything and never write to the remote cache.

A `build` hash leaves test files out, so editing a test reruns only its own package. Keep workspace packages out of the root `package.json`: Turbo adds them and their dependencies to every task's hash, so an edit there would rerun everything, Python included.

## Release

User-facing npm package changes use changesets. Run `bun run changeset` to create a changeset, then `bun run version-packages` to bump package versions. Write each changeset and `meta.chkit.changelog` entry as one or two user-facing sentences, as the `pr-creation` skill describes. Registry templates have independent versions and changelogs; template-only updates must not add package changesets or bump `chkit` or the fixed npm package group.

### Registry integration releases

For template-only changes, release only the affected integration through its `manifest.json` (`meta.chkit.version` and `meta.chkit.changelog`) and generated artifact below. Changes to distributed source, dependencies, or metadata require a template release. Shared runtime, CLI, plugin, or library behavior changes still require ordinary package changesets. In a mixed PR, release each affected surface separately; the presence of registry files never exempts package changes.

Keep at most one new release artifact per integration in a PR. Versions already on the merged base are immutable; artifacts added by the unmerged PR are drafts. Further edits refresh that same draft version and its current `meta.chkit.changelog` entry, without adding intermediate versions. Preserve earlier released changelog entries.

Regenerate with `bun run registry:release -- --base origin/main <provider>` and validate with `bun run check:registry-releases -- --base origin/main`; use the actual PR base if different. Omit provider names to refresh all drafts. Do not hand-edit generated artifacts. `bun run verify` checks release history and source/artifact agreement.

### Releasing (GitHub Actions)

Versions are semver; all published packages share one version (a changesets `fixed` group). A release takes two steps, so the version reaches git before npm and any failure can be re-run:

1. **Release: prepare** (`.github/workflows/release-prepare.yml`) runs on every push to `main`. With pending changesets it keeps one beta PR current, even after a docs-only merge. An open stable release pauses automatic preparation. Admins can dispatch `beta` for recovery or `stable` to graduate the beta line. Each new or refreshed head gets a CI dispatch for the required `verify` check.
2. **An admin reviews and merges the current release PR.** That is the release decision. **Release: publish** (`.github/workflows/release-publish.yml`) runs on every push to `main`; its `detect` job lets through only a commit whose subject is `release: v<version>` (keep the squash title) or a merge of `release/v<version>`. It runs the quality gates and release guards, publishes with `npm publish`, moves dist-tags, then creates the `v<version>` tag and GitHub release. Beta versions publish under `beta` and move `latest` onto them; stable versions publish straight to `latest`. The publish job also requires an admin: when someone else merged, an admin re-runs it.

Publish refuses a release commit that still has unreleased changesets (changesets merged after prepare), because they would ship without a changelog entry. Wait for the next beta PR or dispatch prepare manually. Every step is idempotent: to retry a failed release, re-run its workflow run. A manual dispatch of publish (with an optional `dry_run`) publishes whatever version `main` is at.

Publishing authenticates via **OIDC Trusted Publishing**, so the job runs on a GitHub-hosted runner (`ubuntu-24.04`): Trusted Publishing does not support self-hosted runners, which is how Blacksmith runners register. `bun publish` can't do OIDC, so packages publish with `npm publish --provenance`. `npm publish` copies `workspace:*` into the tarball verbatim, so the script resolves every internal dependency to the current workspace version first (`scripts/workspace-deps.ts`), and `check:packed-deps` packs with `npm pack` after the same resolution. The beta `latest` sync (`npm dist-tag add`) also authenticates via OIDC, which needs npm >= 11.21.0, so the workflow pins `npm@^11.21.0` (npm 12 needs a newer Node than the pinned 22.14.0). No npm token is stored anywhere. The quality gates run `bun run verify` against the local test stack.

**One-time setup** (out of band): on each published package, add a Trusted Publisher (GitHub Actions → `obsessiondb/chkit` → `release-publish.yml` → environment `release`) and enable **Allow npm dist-tag** on it (off by default; without it a beta release publishes, then fails moving `latest`, and needs a re-run). Create the `release` GitHub environment with deployment branches limited to `main`. A package owner must publish the first version of a new npm package before configuring its Trusted Publisher. Install the pkg.pr.new GitHub App for previews.

**Previews:** `.github/workflows/preview.yml` publishes every push to `main` to pkg.pr.new, not npm: `bun add -d https://pkg.pr.new/chkit@<sha>` (or `@main`).

Without CI: `bun run release:prepare [--stable]` opens the release PR from a clean, up-to-date local `main`, and `bun run release:publish [--dry-run]` publishes the merged release from local `main` (prompts for an npm OTP).

### chkit-py (PyPI)

chkit-py has its own version, outside the changesets `fixed` group, and its own changelog (`chkit_python/CHANGELOG.md`). A PR adds a fragment in `chkit_python/changelog.d/` (`<issue>.<type>.md` or `+<slug>.<type>.md`, type `added`, `changed` or `fixed`) instead of editing `CHANGELOG.md`. To release it:

1. In a PR, set `version` in `chkit_python/pyproject.toml` and run `uvx towncrier==26.9.0 build --version <version> --yes` in `chkit_python/`, which moves the fragments into `CHANGELOG.md`. Merge it.
2. Push the tag `chkit-py-v<version>` on that commit of `main`. `.github/workflows/publish-chkit-py.yml` checks that the tag matches the pyproject version, builds and checks the dists with `chkit_python/scripts/build.sh` (the same script `verify` runs), and publishes to PyPI through OIDC Trusted Publishing in the `pypi` environment. No PyPI token is stored anywhere.

To rehearse, run the workflow manually: `dry-run` (the default) builds, checks and smoke-tests without uploading; `testpypi` also uploads to TestPyPI. A version can be uploaded to PyPI (or TestPyPI) only once.

**One-time setup** (out of band, by a `chkit-py` owner on pypi.org): project `chkit-py` → Publishing → add a GitHub trusted publisher with owner `obsessiondb`, repository `chkit`, workflow `publish-chkit-py.yml`, environment `pypi`. Create the `pypi` GitHub environment and limit its deployment tags to `chkit-py-v*`. For TestPyPI rehearsals, add the same publisher on test.pypi.org with environment `testpypi`, and create a `testpypi` GitHub environment.
