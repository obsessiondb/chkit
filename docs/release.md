# Release Process

All 11 published npm packages share one semver version (a changesets `fixed` group) and publish together. While in beta, versions carry a `-beta.N` suffix. Registry templates are released independently, without an npm package bump.

## Registry template releases

Template-only updates must not add package changesets or bump `chkit`. Advance the affected provider's `meta.chkit.version` and current `meta.chkit.changelog` entry in `registry/<provider>/manifest.json`, then regenerate its artifact with `bun run registry:release -- --base origin/main <provider>` and validate with `bun run check:registry-releases -- --base origin/main`. Use the actual PR base if different. Keep one new draft artifact per integration per PR; subsequent edits refresh that same version. Preserve artifacts and changelog entries already present in the merged base.

Merging makes the committed `registry/<provider>/releases/<version>.json` available to the official GitHub-backed CLI. The docs build separately generates the static catalog, latest aliases, and integration pages; production deployment requires both CI test jobs to pass. No npm prepare or publish step is needed for a template release. See the [registry authoring guide](../apps/docs/src/content/docs/api-sync/registry-authoring.md) for the full workflow.

Shared runtime, CLI, plugin, and library behavior changes still need package changesets. A mixed PR releases templates and packages separately; touching registry files does not exempt package changes.

## Releasing

**An admin reviews and merges the current release PR to ship a beta.** Keep the squash title `release: v<version> (#N)` so "Release: publish" recognizes the release commit.

"Release: prepare" runs on every push to `main`. When package changesets are pending, it versions the packages and opens or updates one `release/v<version>` PR with the changelog. It dispatches CI on each new head so the required `verify` check runs without approval. With no pending changesets, it skips release CI. If the last pending changeset was reverted, it closes the obsolete beta PR and leaves the branch and any stable PR intact.

Admins can still run "Release: prepare" from GitHub Actions. Choose `beta` to retry preparation or `stable` to graduate the beta line to GA (for example, `0.2.0-beta.N` becomes `0.2.0`). Outside prerelease mode, `stable` cuts a stable release from pending changesets. Manual preparation supersedes open release PRs for other versions.

"Release: publish" then runs the quality gates and release guards, publishes every package to npm, moves dist-tags, and creates the `v<version>` tag and GitHub release.

| Version | npm dist-tags |
|---------|---------------|
| prerelease (`0.2.0-beta.9`) | `beta`, and `latest` is moved onto it (the docs use unqualified installs) |
| stable (`0.2.0`) | `latest` |

### When main moves before you merge

Wait for the PR's prepared commit to match the latest `main` and for `verify` to pass on that head. Beta PRs refresh automatically even after a merge without a changeset. An open stable PR pauses automatic beta preparation. Refresh it manually with `stable` when `main` moves.

Publish refuses a release commit with unreleased changesets because those changes would ship without a changelog entry. If a stale PR merged, wait for the next beta PR or prepare the intended channel manually.

### Retrying a failed release

Re-run the failed "Release: publish" run. Every step skips what is already done: published packages, dist-tags, the GitHub release. The publish job only runs for repo admins; if someone else merged the release PR, an admin re-runs it.

A manual dispatch of "Release: publish" publishes whatever version `main` is at; `dry_run` rehearses it with `npm publish --dry-run`.

## Previews

Every push to `main` is published to [pkg.pr.new](https://pkg.pr.new), not npm:

```bash
bun add -d https://pkg.pr.new/chkit@<sha>   # a specific commit
bun add -d https://pkg.pr.new/chkit@main    # latest main
```

Sibling `@chkit/*` dependencies resolve to the same commit's previews.

## Adding a Changeset

Every user-facing npm package change needs a changeset. Template-only changes use the independent workflow above, not a changeset. Preparing another beta requires pending package changesets; graduating an existing beta line to stable does not.

```bash
bun run changeset
```

Or create a file in `.changeset/`:

```markdown
---
"@chkit/core": patch
---

Description of the change.
```

Use `patch` while in beta. `major` changesets are rejected.

## How publishing works

- **npm auth:** OIDC Trusted Publishing from GitHub Actions; no npm token for the publish itself. Trusted Publishing does not support self-hosted runners, so the job runs on GitHub-hosted `ubuntu-24.04` (Blacksmith runners register as self-hosted).
- **`npm publish`, not `bun publish`:** bun cannot publish via OIDC. `npm publish` copies `workspace:*` into the tarball verbatim, so the script rewrites every internal dependency to the current workspace version before publishing and restores `package.json` afterwards (`scripts/workspace-deps.ts`). `check:packed-deps` packs with `npm pack` after the same rewrite and fails on any leftover `workspace:` or stale pin.
- **dist-tags:** moving `latest` onto a beta (`npm dist-tag add`) authenticates via OIDC too, which needs npm >= 11.21.0. The workflow pins `npm@^11.21.0`. No npm token is stored anywhere.
- **Quality gates:** `bun run verify` (typecheck, lint, test and build against the local test stack in `test/infra`), as in CI's `verify` job.

## One-time setup

- On each of the 11 packages on npmjs.com: add a Trusted Publisher → GitHub Actions → `obsessiondb/chkit`, workflow `release-publish.yml`, environment `release`, and enable **Allow npm dist-tag** (off by default). Without it a beta release publishes but fails to move `latest`; enable it and re-run the run.
- In the GitHub repo: create the `release` environment with deployment branches limited to `main`.
- Install the [pkg.pr.new GitHub App](https://github.com/apps/pkg-pr-new) on the repo.

## Without CI

From a clean `main` that matches `origin/main`:

```bash
bun run release:prepare [--stable]   # opens the release PR as you
bun run release:publish [--dry-run]  # after merging: publishes from local main, prompts for an npm OTP
```

## Prerelease Mode

The repo is in changesets prerelease mode (`beta`), tracked in `.changeset/pre.json`. In pre mode, released changeset files stay on disk and are listed in `pre.json`; a changeset counts as unreleased when its file is not listed there. A `stable` prepare exits pre mode; the next `beta` prepare enters it again.
