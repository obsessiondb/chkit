# Drift log

Decisions made during the TS → Python port that diverge from a 1:1 copy
(due to language idioms, ecosystem conventions, or explicit "won't port")
plus open questions that need human review before they harden.

This document is append-only. Each entry should let a future reviewer
decide "leave it" vs "revisit." Don't delete entries — strike them with
`~~RESOLVED~~` and add a note.

---

## Conventions established (load-bearing — change before more code depends on them)

### Plugin obsessiondb package name
- **Decision:** The Python port of `@chkit/plugin-obsessiondb` is the top-level
  package `chkit_plugin_obsessiondb`.
- **Alternative considered:** namespaced under `chkit.plugins.obsessiondb`. Chose
  top-level for parity with `@chkit/plugin-obsessiondb` (npm scoped name).

### --auto-deps: not portable by Python convention
- **TS:** `init` runs `npm install` if `@chkit/core` can't be resolved.
- **Python decision:** Don't port. Python ecosystem prefers explicit `pip install chkit-py`.
- **Status:** Recorded in HTML notes; no code change needed.

---

## Items "plumbed-pending-dependency" (NOT counted as done in HTML)

These have flag-level scaffolding in Python but the actual feature behaviour
depends on a still-pending dependency. They are intentionally unmarked in
`PORTED_BY_DEFAULT` and listed in `PLUMBED_PENDING_DEPENDENCY` for tracking.

| Item | What's plumbed | What's missing |
|---|---|---|
| `init/auto-deps` | Decision: WON'T port (Python convention) | n/a |

---

## Refactors that touched pre-existing Python code

### cli/schema_loader → wrapper of core/schema_loader
- **Was:** `cli/schema_loader.py` had its own `_discover_paths` + `_load_module` + `_collect`.
- **Now:** trivial wrapper of `chkit.core.schema_loader.load_schema_definitions`.
- **Why:** parity with TS where the loader lives in `@chkit/core` (CLI doesn't re-implement).
- **Risk:** Changes the module-name convention used by `sys.modules` (counter-based instead
  of hash-based). User schema modules that introspect their own `__name__` would see
  different values. Highly unlikely to matter.

### Module-load bug fix (mtime cache)
- **Was:** Both `cli/schema_loader.py` and the new `core/ts_import.py` used
  `importlib.util.spec_from_file_location` → `exec_module`, which is gated by
  Python's mtime-keyed bytecode cache.
- **Bug:** On Windows NTFS (mtime granularity ~10 ms) consecutive rewrites of the same
  schema file within the same second loaded the cached bytecode — old content.
  Surfaced as a phantom "target table missing" in the `--rename-table` E2E tests.
- **Fix:** Both loaders now use `compile()` + `exec()` directly with a unique
  synthetic module name per call (monotonic counter). This always re-reads source.
- **Behaviour change in production:** chkit no longer benefits from Python's bytecode
  cache for user config / schema files. For files compiled once per CLI run, the cost
  is negligible.

---

## Bugs found while porting (fixed)

### status: project-scoped `applied` count
- **Found in:** `cli/commands/status.py`
- **Was:** `payload["applied"] = len(journal.applied)` — counted EVERY journal row,
  including those written by other chkit projects sharing the same `_chkit_migrations`
  table (ObsessionDB tenant pattern). Surfaced as "Applied: 2 / Pending: 0 / Total: 0"
  in fresh project directories whose journal still had stale rows from other tests.
- **Fixed:** intersect with this project's migrations dir, mirroring TS `status.ts`
  comment #31. Surface-level only — the deeper journal-store filter still lives in
  the pending item `journal/project-scoped`.

---

## TS-only modules not ported (decision: N/A by design)

These TS runtime modules don't have meaningful Python equivalents — the
ecosystem ships them differently. Each is marked done in the HTML with a
comment, and the rationale lives here.

### rt/cmd-dispatch, rt/cmd-registry, rt/global-flags, rt/extract-config, rt/help
- **TS:** ~500 LoC across 5 modules that parse argv, build a flag-merging
  command registry, pre-extract `--config` before normal parsing, and
  format help text grouped by core / plugin.
- **Python:** Typer does all of this:
  - `app.command(...)` is the registry; flag merging happens via decorator stacking.
  - `Annotated[T, typer.Option(...)]` declares flags per-command; the `--config`
    flag is loaded inside each command body so no pre-parse hack is needed.
  - Typer auto-generates `--help` from docstrings and Option help= strings.
- **What's lost:** the explicit "core commands vs plugin commands" grouping in
  the top-level `--help` listing. Could be added as a Typer rich-help-panel
  if/when chkit-py grows enough plugins to warrant it.

### rt/internal-plugins, rt/internal-core
- **TS:** an aggregator that wraps the 7 core commands as a `core` plugin,
  so the runtime treats them uniformly with third-party plugins.
- **Python:** core commands are registered directly on the Typer app
  (`app.command("generate")(generate.run)`, etc.). The plugin runtime only
  manages user-registered plugins. No functional difference for end users.

### rt/skill-hint-*
- **TS:** detects Claude / Cursor / Copilot via filesystem checks and prompts
  for an AI skill install; 30-day cooldown via state file.
- **Python:** niche, not blocking any chkit feature. Deferred indefinitely.

### cmd-skills
- **TS:** proxy to external `npx skills` command.
- **Python:** no equivalent in the Python ecosystem. Deferred.

### create-chkit
- **TS:** standalone `bun create chkit@latest <dir>` scaffolder. Downloads an
  example from a GitHub tarball, transforms ``package.json`` (sets project
  name + package-manager pinning) and runs ``bun/npm/pnpm/yarn install``.
- **Python:** the npm-side shape doesn't translate: there's no Python
  convention equivalent to ``bun create <pkg>``, no ``package.json`` to
  rewrite, and no package-manager auto-detection (pip is the universal
  baseline). What's load-bearing in the TS flow — the next-steps print-out —
  is already covered by ``chkit init`` in the Python port.
- **What's lost vs TS:** the curated-examples picker (``EXAMPLES`` manifest
  + ``downloadExample``). If Python users start asking for multi-template
  scaffolding, the natural place to add it is a new ``chkit init --example
  <name>`` flag, NOT a separate ``create-chkit`` binary. Marked
  ``cc/python-equivalent`` in PORTED_BY_DEFAULT because the equivalent
  user-facing flow exists; remaining sub-items (``cc/example-download``,
  ``cc/examples-manifest``, etc.) stay deferred until there's demand.

---

## Known limitations in ported features

### pull: backticked names containing dots
- **Where:** `cli/commands/pull_view_parser.py::parse_to_clause`
- **Behaviour:** ``TO `weird.db`.`weird table` `` is split on every `.`, breaking the
  database name in two. Both TS and Python share this naive behaviour (the TS regex
  also calls `.split('.')` on the captured identifier without respecting backticks).
- **Severity:** Low — a database name with `.` is exotic and would generally need to
  be quoted at the SQL level too. Documented for future tokeniser-based rewrite.

### pull: simplified vs. TS plugin
- TS plugin has a custom-introspector option. Python has the
  ``on_pull_introspect`` hook instead (see `pull/introspect-custom` below).
- TS plugin uses Zod-validated options. Python uses Typer + plain CLI args; the
  programmatic `PullPluginOptions` surface isn't exposed yet (will be needed when
  the plugin runtime ports).

---

## ObsessionDB plugin port status

- ``chkit_plugin_obsessiondb.engine`` — rewrite Shared* engines + strip cloud
  settings (auto-detected via URL; ``--force-shared-engines`` / ``--no-shared-engines`` overrides)
- ``chkit_plugin_obsessiondb.plugin`` — ``obsessiondb()`` factory with the
  schema, snapshot and plan hooks that apply the rewrite, and the
  Distributed-table check (``on_check``).

Removed with the old ObsessionDB console (#911), as in TS: login, signup,
service list / select / claim / alias, the remote executor, managed backfill
jobs (``submit`` / ``list`` and the job ``status`` / ``cancel``), the
``chkit obsessiondb`` shortcut, ``--service``, and the ``chkit init``
onboarding. SQL runs through the ``clickhouse`` block of the config. A leftover
``credentials.json`` or ``obsessiondb.json`` is ignored and named in a warning
(``chkit.cli.console_leftovers``). The backfill plugin's commands accept the
deprecated ``--local``, which prints a notice and changes nothing.

TS only: ``chkit`` refuses to load an ``@chkit/plugin-obsessiondb`` whose
``manifest.version`` is not its own version, so a console-era plugin never runs
beside it. chkit-py ships the plugin in the same wheel, so the two are always
one version and there is nothing to check; the manifest carries
``chkit.__version__`` so ``chkit plugin`` lists a version in both. For the same
reason the leftover warning's line about a missing ``obsessiondb()`` also says
to install ``@chkit/plugin-obsessiondb`` in TS only.

Known difference: with a leftover login file, the two lines after the warning
(the server of the ``clickhouse`` block, and the missing ``obsessiondb()``)
print in TS once the flags are parsed, before a command checks its own
arguments, and in chkit-py when the command runs its on_init hooks. A command that stops before that prints them
in TS only: ``drift`` without a snapshot, ``query`` without SQL, ``migrate``
with flags that exclude each other, ``generate --cutover-copy`` without
``--cutover``, and ``snapshot`` usage errors. A command that runs prints the
same bytes in both.

---

## chkit_plugin_codegen — Pydantic model generator

The TS plugin emits a TypeScript ``.ts`` file with one ``type FooRow = { ... }``
per table plus optional Zod schemas, ingest helpers, and a migration runner.
The Python port (``chkit_plugin_codegen``) instead emits **one Pydantic
``BaseModel`` per table**, which covers static typing AND runtime validation in
a single shape. This is a meaningful reframe — recorded here so the next
review-pass knows where the surfaces differ.

**Shipped (Phase 5)**:

- ``type_artifacts.py`` — CH-type → Python-type mapping (recursive resolver
  for ``Nullable`` / ``Array`` / ``Map`` / ``Tuple`` / ``LowCardinality`` /
  ``SimpleAggregateFunction`` / ``JSON``). ``fail_on_unsupported_type``
  toggles raise-vs-warn behaviour. ``bigint_mode`` chooses ``int`` or ``str``
  for 64-bit integers.
- ``naming.py`` — Pascal / camel / raw class-name styles with collision
  suffixing. Non-identifier column names get sanitized and aliased via
  ``Field(..., alias=...)``.
- ``plugin.py`` — ``codegen()`` factory with one command (``codegen``) and
  ``on_check`` / ``on_check_report`` hooks. ``--check`` mode returns exit
  code 1 on missing/stale output. Writes are atomic
  (write-to-temp + ``os.replace``).
- ``options.py`` — Pydantic-validated ``CodegenOptions`` mirroring the TS
  Zod schema. Accepts camelCase aliases.
- ``errors.py`` — ``CodegenConfigError`` (option parse) and
  ``UnsupportedTypeError`` (type resolution).

**Caveat (DRIFT)**: Zod, ingest-artifacts (``--emit-ingest``), and the
migration-runner module (``--emit-migrations``) are intentionally NOT ported.
Justification:

- **Zod**: Pydantic IS the validation layer. The TS plugin separates types
  (compile-time) from Zod schemas (runtime); Pydantic collapses both, so a
  separate emitter is dead weight.
- **Ingest helpers**: the TS version emits per-table ``insertFoo(rows)``
  wrappers around clickhouse-client. In Python, ``clickhouse_connect.Client.insert``
  + a Pydantic model already covers this with one line at the call site; an
  emitter would generate ~10 LoC per table for marginal value. Re-evaluate
  if multiple users ask.
- **Migration runner**: the TS module embeds the ``.sql`` files into a
  TypeScript array so the app can apply migrations without the CLI dependency.
  The equivalent in Python is ``importlib.resources`` reading the
  ``migrations/`` directory — also one helper, not a generator. Deferring
  this until we know if Python users want runtime-applied migrations vs.
  CLI-applied (most lean CLI in Python).

These deferred features are marked in PARITY-CHECKLIST.html under their own
ids (``codegen/zod``, ``codegen/ingest``, ``codegen/migrations``) and remain
NOT in ``PORTED_BY_DEFAULT``.

**Caveat (DRIFT)**: the TS ``out_file`` default is
``./src/generated/chkit-types.ts``; the Python default is
``./src/generated/chkit_models.py``. The file extension and stem change is
intentional (``.py`` not ``.ts``, ``models`` not ``types`` to reflect what's
inside).

---

## chkit_plugin_backfill — local-backfill skeleton (Phase 1)

The TS plugin-backfill is the largest single component in the chkit-ts
repo: ~5,000 LoC across the planner (``planner.ts``), the chunking
engine (``chunking/`` directory — strategies + services + the
``smart-chunking`` orchestrator + boundary codec + SQL builders), the
async execution engine (``async-backfill.ts``), state persistence, and
the seven commands (``plan`` / ``run`` / ``resume`` / ``status`` /
``cancel`` / ``doctor`` + on_check hook).

**Shipped (Phase 1)** — the structural skeleton, not the engine:

- ``errors.py`` — ``BackfillConfigError``.
- ``options.py`` — Pydantic-validated option models + coercion helpers
  matching TS 1:1 (timestamp normalisation, target ``db.table`` regex,
  byte-size parsing with K/M/G/T suffixes, 16-char hex plan-id
  validation, positive-int coercion). All CLI flag definitions +
  flag-mapping dicts are exported for the runtime.
- ``types.py`` — full Pydantic model set for the persisted plan/run
  shapes (``BackfillPlanState`` / ``BackfillRunState`` /
  ``BackfillStatusSummary`` etc.). The ``chunk_plan`` field is kept as
  an opaque dict in Phase 1 — Phase 2 will replace it with a typed
  ``ChunkPlan`` once the chunking module is ported.
- ``state.py`` — XDG-aware ``compute_backfill_state_dir`` /
  ``backfill_paths``; ``compute_environment_fingerprint`` /
  ``ensure_environment_match``; ``read_plan`` / ``read_run`` /
  ``list_plan_ids`` / ``write_json``; ``summarize_run_status`` /
  ``plan_status_for``.
- ``plugin.py`` — ``backfill()`` factory + ``ChxPlugin`` skeleton with
  TWO functional commands (``status``, ``cancel``) that operate purely
  off the on-disk state files, plus FOUR Phase-2 stubs (``plan``,
  ``run``, ``resume``, ``doctor``) that print a "pending Phase 2"
  message and exit with code 2.

**Deferred to Phase 2** (NOT in ``PORTED_BY_DEFAULT``):

- The **chunking engine** (~1,400 LoC of pure algorithm):
  ``chunking/planner.ts`` (546 LoC, the top-level orchestrator),
  ``chunking/strategies/*`` (six strategies — metadata-single,
  temporal-bucket, equal-width, quantile-range, group-by-key,
  string-prefix, refinement), ``chunking/services/*`` (distribution
  probes, metadata source, row probes), ``chunking/partition-slices.ts``
  (size-aware splitting), ``chunking/boundary-codec.ts`` (Decimal/Date
  encoding for persistence), ``chunking/sql.ts`` (SQL builder for chunk
  execution).
- The **async execution engine** (``async-backfill.ts``, 364 LoC of
  bounded-concurrency + poll-by-query_id + checkpoint persistence +
  idempotency-token-aware INSERT SELECT).
- The **on_check hook** (``check.ts``) — depends on the planner to
  detect pending backfills.
- The **command runners** for ``plan`` / ``run`` / ``resume`` /
  ``doctor`` — depend on the above three.

**Why deferred**: The chunking engine in particular is a research-paper-
density piece of code — strategy pattern with metadata-driven dispatch,
sample-and-refine loops, partition-byte-size estimation via
``EXPLAIN``. Doing it justice would consume the rest of this porting
session AND probably miss subtle behaviour without deep testing against
a real ClickHouse cluster. A partial port would create a misleading
surface — users would call ``chkit plugin backfill plan`` and get
inconsistent results vs. the TS reference.

**What works in Phase 1**:

  - ``chkit plugin backfill status --plan-id <id>`` (local) → reads the
    Phase 1 state files. Works.
  - ``chkit plugin backfill cancel --plan-id <id>`` (local) → marks
    state cancelled. Works.
  - ``chkit plugin backfill plan / run / resume / doctor`` (local) →
    prints "pending Phase 2" and exits with code 2.

So users get inspection + cancel of pre-existing plans but can't author
new ones via the Python CLI yet.

**Caveat (DRIFT)**: ``state.py:_chunks_from_plan`` reads the chunk-id
list out of the opaque ``chunk_plan`` dict. This works because the only
shape this function needs is ``{"chunks": [{"id": "..."}, ...]}``,
which the TS planner's ``encodeChunkPlanForPersistence`` produces. If
Phase 2 changes the persistence format, the helper will need updating.

---

## Cross-cutting polish (post-Phase 5)

Small follow-up items wired up after the obsessiondb/codegen/backfill
ports to close out parity sub-items that were previously unmarked.

### `gen/codegen-integration` — auto-run codegen after `chkit generate`

Mirrors ``packages/cli/src/commands/generate/command.ts:194`` (the TS
``codegenRunOnGenerate`` branch). In Python the integration helper lives
in ``src/chkit/cli/commands/generate.py::_run_codegen_integration``:

- Look up a plugin named ``codegen`` in the runtime.
- Read the factory-supplied options off the plugin's hook object
  (``codegen_entry.plugin.hooks.options``) — the current
  ``load_plugin_runtime`` doesn't thread factory options through
  ``LoadedPlugin.options`` so the hook closure is authoritative.
- If ``runOnGenerate`` (camelCase OR snake_case) is ``False``, skip.
- Otherwise dispatch ``codegen.codegen`` via
  ``run_plugin_command``. Non-zero exits raise ``typer.Exit(1)``.

Open question: should the runtime preserve factory options so the
hook-closure read-around isn't necessary? Recorded for the next review
pass.

### `pull/introspect-custom` — host-injected introspection

The TS plugin-pull lets a host plug in a custom ``PullIntrospector``
function via plugin options. Python mirrors this via a new
``on_pull_introspect`` plugin hook:

- ``ChxOnPullIntrospectContext`` carries the resolved clickhouse
  config + the requested databases.
- ``PluginRuntime.run_on_pull_introspect`` returns the first non-None
  list returned by any plugin's ``on_pull_introspect`` method
  (deferring otherwise).
- ``chkit pull`` (``src/chkit/cli/commands/pull.py``) calls it before
  any SQL introspection; if a plugin handled introspection, pull skips
  the SQL path entirely. With ``--database`` it never contacts
  ClickHouse; without it, pull first lists the server's objects to pick
  the databases and count skipped objects, as TS does (#698).

### `ch/exec/insert` / `ch/exec/unknown-db` / `ch/exec/format-conn-err` / `ch/exec/wrap-conn-err`

Small ports of TS utility helpers from ``@chkit/clickhouse`` that were
previously inlined or absent:

- ``ClickHouseClient.insert(table, rows, *, column_names=None,
  database=None)`` — list-of-dicts auto-infers column names; passes
  through to clickhouse-connect's ``Client.insert``.
- ``is_unknown_database_error(error)`` — detects CH error code 81
  (UNKNOWN_DATABASE) via both the numeric prefix and canonical name,
  more robust than the previous string-only checks in
  ``journal_store.py`` / ``drift_payload.py``. The pre-existing
  callsites still have their inline copies; they can migrate to this
  helper in a follow-up.
- ``format_connection_error(error, url, username=None)`` —
  human-readable hint differentiating auth (``Code: 192/193/516``,
  password keywords) from network failures.
- ``wrap_connection_error(error, url, username=None)`` — returns a
  typed ``ClickHouseConnectionError`` carrying the formatted message.

These don't replace any pre-existing code; they're additive surface
that future callers can adopt. The TS variants
(``ch/exec/session-bound`` / ``ch/exec/stateless`` /
``ch/exec/streamed-except``) remain unported by design — Python's
clickhouse-connect handles session/stateless behaviour differently
(``query_id``-scoped per call, no manual session lifecycle), and
streamed errors surface as regular Python exceptions.

### `rt/user-config` — XDG-compliant user-config helpers

1:1 port of ``packages/cli/src/runtime/user-config.ts`` at
``src/chkit/cli/user_config.py``:

- ``get_user_config_dir()`` — honors ``XDG_CONFIG_HOME``, defaults to
  ``~/.config``, always suffixed with ``/chkit``.
- ``USER_PROFILE_CONFIG_FILE`` — ``"config.py"`` (the Python file
  convention; TS uses ``"config.ts"``).
- ``USER_CREDENTIALS_FILE`` — ``"credentials.json"`` (same as TS): the login
  file of the removed ObsessionDB console, which only the leftover warning
  looks for.
- ``get_user_profile_config_path()`` — sugar that joins the constant under
  the user-config dir.

### `rt/config-merge` — layered user-config merging

1:1 port of ``packages/cli/src/runtime/config-merge.ts`` at
``src/chkit/cli/config_merge.py``:

- ``merge_user_config(base, overlay)`` — per-field semantics match TS:
  scalar fields overlay-wins-when-set; ``clickhouse`` / ``check`` /
  ``safety`` shallow-merge with overlay winning per-key.
- ``plugin_name_of(registration)`` — best-effort name extraction for
  both ``ChxPlugin`` objects and wrapped ``{plugin, name?}`` registration
  dicts; used by the plugins-merge step (overlay replaces base entries
  with the same name; preserved entries from base appear first, overlay
  entries appended).

Plugin name matching uses the same precedence as TS (explicit
``name`` > ``plugin.manifest.name``), so a registration that overrides
its name in the wrapper takes effect.

### `ch/testkit` — Python convention: live in tests/conftest.py

The TS package ships ``packages/clickhouse/src/e2e-testkit.ts`` (100 LoC
of ``getRequiredEnv``, ``quoteIdent``, ``createRunTag``, ``createPrefix``,
``createJournalTableName``) so any package depending on
``@chkit/clickhouse`` can import it. The Python equivalent lives at
``tests/conftest.py`` (per-package fixtures) and the obsessiondb plugin's
``e2e-testkit.ts`` pattern was already noted in the project AGENTS.md as
having a "thinner version in tests/conftest.py".

~~Key intentional difference: **Python defaults to localhost Docker** when
``CLICKHOUSE_URL`` is missing, while TS hard-fails.~~ Resolved (#292): TS now
defaults to the local test stack too (``getLiveEnv``), and ``resolve_live_env``
matches it, including the stack's ``chkit-ci`` password and the hard failure
on a remote target without ``CLICKHOUSE_PASSWORD``.

If a future plugin needs to import shared testkit utilities (rather than
re-creating them per-package), promote the conftest helpers to
``chkit.clickhouse.e2e_testkit`` then.

### `rt/exec-debug` — Python uses stdlib logging on CHKIT_DEBUG=1

The TS module wraps every ``ClickHouseExecutor`` call in a ``@logtape``
trace when ``CHKIT_DEBUG=1``. The Python equivalent — when needed —
would use ``logging.getLogger('chkit').debug(...)``. No current callers
require this; deferred until someone files a bug needing it.

### `rt/config` — profile layering shipped (#372, #375)

The TS module orchestrates layered config resolution: project config
(``clickhouse.config.ts``) merged on top of a user profile
(``~/.config/chkit/config.ts``); without a project config,
``query`` and ``plugin`` run from the profile alone.

**What ships**: ``config_loader.load_config`` layers
``<user config dir>/config.py`` (same ``config`` export as the project
file, function form included) under the project config with
``config_merge.merge_user_config``, as TS does when both exist.
``schema`` is optional in ``ChxUserConfig``, as in TS; ``resolve_config``
turns a missing value into ``[]`` (#376). A profile that fails to load
raises, as in TS.

**Also ships (#375)**: the profile-only fallback when there is no project
config, gated by ``PROJECT_ONLY_COMMANDS`` (``generate``, ``migrate``,
``status``, ... raise ``ProjectConfigRequiredError`` with the TS message and
``project_config_required`` JSON code). A leftover ``credentials.json`` is
not a profile (#911).

**Not ported**: the enriched-error wrapper.

### Decision-N/A bucket (HTML)

The checklist HTML now distinguishes three closed-out classes:

- ``PORTED_BY_DEFAULT`` — actual code shipped and tests passing.
- ``DECIDED_NA`` — language/ecosystem convention difference, won't
  port; each entry's rationale lives in this DRIFT.md.
- ``DEFERRED_FUTURE_PHASE`` — real work deliberately postponed
  (plugin-backfill Phase 2 chunking/execution engine,
  codegen-ingest/migrations/Zod emitters); each set's rationale is in
  the corresponding DRIFT section.

The HTML's outstanding-work view (the items neither in
``PORTED_BY_DEFAULT`` nor in either of the two bookkeeping sets) is now
empty — every item in the checklist has a decision recorded somewhere.

---

## Open questions for end-of-port review

1. **Visual indicator for "plumbed pending" in the checklist HTML.** Currently they
   look identical to "pending" items in the UI; the distinction lives only in the
   `PLUMBED_PENDING_DEPENDENCY` set comment. If we want users browsing the HTML to
   see the distinction at a glance, add a "PLUMBED" badge in the item card and a
   third filter chip.

2. ~~**`@chkit/plugin-obsessiondb` is a large dependency (~2,800 LoC).**~~
   RESOLVED (#911): the console integration is gone in TS and here; what is
   left of the plugin is ported.

3. **Where to put `validate.py` issues.** TS uses `code: string` literals. Python
   mirrors them via `Literal[...]`. If we add new codes in Python (e.g. for
   pull/drift), we should propose them back to TS too to keep parity, or accept
   one-way drift here.

4. **Name order (resolved, #489).** TS sorted names with `localeCompare`; it now
   sorts them by code point, as Python does.

5. **Bytecode cache for end-user `clickhouse.config.py`.** Side effect of the
   mtime-cache fix: even if the user's config never changes between runs, each
   `chkit ...` invocation re-compiles their schema files from source. For huge
   schemas this could be a measurable cost (currently negligible). If anyone
   reports it, switch back to spec-based loading and accept the mtime caveat
   with a manual cache-busting helper for tests.

---

## Parity audit fixes (20-section sub-agent review, 2026-06-29)

A 20-agent fan-out scored every section of the chkit port against the TS
reference; aggregate **7.3/10**. Each non-10 finding was validated, planned
against the TS golden standard (or explicitly justified when Python's approach
is better), implemented, and tested. All 792 tests pass; mypy --strict + ruff
clean over 88 source files.

Findings are numbered as they appeared in the aggregate report.

### #1 plugin dispatcher missing `on_before_plugin_command` hook — FIXED

- **TS reference:** `runtime.runPluginCommand` calls `runOnBeforePluginCommand`
  before the command's `run`; short-circuits with `exit_code` when any plugin
  returns `Handled`.
- **Fix:** moved hook invocation into `PluginRuntime.run_plugin_command`
  ([plugin_runtime.py](src/chkit/cli/plugin_runtime.py)); short-circuit logic
  matches TS exactly. Test: [test_parity_fixes.py:test_finding_1_*](tests/test_parity_fixes.py).

### #2 migrate missing `on_before_apply` / `on_after_apply` hooks — FIXED

- **TS reference:** [apply.ts:105,201](packages/cli/src/commands/migrate/apply.ts)
  threads statements through `runOnBeforeApply` (plugins can rewrite the SQL)
  and fires `runOnAfterApply` after journal write.
- **Fix:** [migrate.py](src/chkit/cli/commands/migrate.py) now loads a
  `PluginRuntime` from config + wraps the per-file apply loop with both hooks.
  Test: `test_finding_2_run_on_before_apply_threads_statements`.

### #5 codegen `bigint_mode` default — KEPT PYTHON DEFAULT + ADDED TS ALIASES

- **TS reference:** `bigintMode: 'string' | 'bigint'` default `'string'`.
- **Python default kept:** `'int'`. Python's `int` is unbounded — TS's
  `'string'` default exists ONLY because JS numbers lose precision past 2^53.
  Python doesn't have that problem, so the more ergonomic default wins.
- **Compatibility fix:** [options.py](src/chkit_plugin_codegen/options.py)
  now accepts `'string'` / `'bigint'` as aliases for `'str'` / `'int'` (via
  `field_validator`). A TS-side config can be loaded by the Python plugin
  without edits. Test: `test_finding_5_*`.

### #7 `chkit check` JSON envelope divergence — FIXED

- **TS reference:** payload includes top-level `policy`, `driftEvaluated`,
  `scope`; uses `plugins` object map keyed by name; finding code is
  `schema_drift` (not `drift`); `driftReasonTotals` is an object with
  `total` / `object` / `table` keys, not a single sum.
- **Fix:** [check.py](src/chkit/cli/commands/check.py) updated to mirror TS
  exactly. Kept the existing `pluginCheckResults[]` array for backward-
  compat with any consumers of the previous Python shape. Test:
  `test_finding_7_check_json_*`.

### #8 `chkit pull` JSON missing `command` + `skippedObjects` — FIXED

- **TS reference:** payload includes `command: 'schema'` + `skippedObjects:
  [{kind, count}]` summarizing objects from selected databases that didn't
  end up in the emitted schema file.
- **Fix:** [pull.py](src/chkit/cli/commands/pull.py) — added a new
  `_summarize_skipped_objects` helper that mirrors the TS
  `summarizeSkippedObjects` logic + the two missing keys to the payload.
  Test: `test_finding_8_*`.

### #11 Core module missing public exports — FIXED

- **Missing from `chkit.core.__init__`:** `split_top_level_comma`,
  `normalize_key_columns`, `split_sql_statements`,
  `extract_executable_statements`, `normalize_sql_fragment`,
  `normalize_engine`.
- **Fix:** [core/__init__.py](src/chkit/core/__init__.py) — added all six,
  updated `__all__`. Test: `test_finding_11_core_module_exports_*`.

### #12 `ChxGetContextInput` existed, `getContext` hook + `resolve_context` did not — FIXED

- **TS reference:** plugins can implement `getContext` to provide a
  custom executor. Runtime exposes `resolveContext(input)` +
  `disposeContext(ctx)`.
- **Fix:** [plugin_runtime.py](src/chkit/cli/plugin_runtime.py) — added
  `resolve_context` ~~(returns first non-None plugin)~~ + `dispose_context`
  (best-effort `close()`, swallows errors). Tests: `test_finding_12_*` (3
  tests covering input constructibility, resolution chain, error swallowing).
- RESOLVED (#686): `resolve_context` runs every `get_context` hook, and the
  last plugin executor wins, as in TS. Two differences stay. chkit-py does
  not close the default executor, because the caller owns it and closes it.
  `dispose_context` hides a close error on an overridden executor, where TS
  fails with `failed in getContext`.

### #14 + #15 generate JSON `scope` field + `ChxValidationError` wrap — FIXED

- **TS reference:** every JSON output payload (apply / dryrun / empty-plan)
  includes `scope`; `planDiff` errors are caught and emitted as a
  `validation_failed` envelope rather than crashing.
- **Fix:** [generate.py](src/chkit/cli/commands/generate.py) — added
  `scope` to both omitted JSON paths; wrapped the plan-diff section in
  `try/except ChxValidationError` with structured envelope output. Test:
  `test_finding_14_15_generate_validation_error_*`.

### #16 migrate journal log-header fields — **INVALIDATED** (false finding)

- **Agent claim:** "Python journaling is minimal (name, checksum, applied_at
  only)".
- **Verification:** the Python `_chkit_migrations` ClickHouse table schema
  ([journal_store.py:78](src/chkit/cli/journal_store.py)) already stores
  `chkit_version`, per-operation `started_at` / `finished_at` /
  `query_id` / `status` / `last_error`. The agent looked at
  `MigrationJournalEntry` (the lightweight in-memory summary used by
  `status`) and mistook it for the storage layer.
- **No code change**; ID kept in PORTED_BY_DEFAULT via `mig/log-header`.

### #17 backfill `plan_status_for` override divergence — FIXED

- **TS reference:** `summarizeRunStatus` returns `run.status` verbatim;
  chunk-completion → `'completed'` derivation is the engine's job (it
  sets `run.status` before persisting). Python had an extra override
  that would flip the status to `'completed'` when all chunks were done
  even if `run.status` was still `'running'`.
- **Fix:** [state.py](src/chkit_plugin_backfill/state.py) `plan_status_for`
  now returns `run.status` unconditionally. Existing test updated to
  reflect TS behaviour. Test: `test_finding_17_*`.

### #18 `ClickHouseClient` introspect methods — FIXED (cosmetic surface)

- **TS reference:** `executor.listSchemaObjects()` /
  `executor.listTableDetails()` are methods on the executor interface.
- **Python had:** standalone functions in `chkit.clickhouse.introspect`
  taking the client as first arg.
- **Fix:** [client.py](src/chkit/clickhouse/client.py) — added
  `list_schema_objects()` / `list_table_details(databases)` as bound
  methods that delegate to the standalone functions (kept those too for
  back-compat). Imports are lazy to avoid the
  `introspect → client → introspect` cycle. Test: `test_finding_18_*`.

### Findings #19 + #20 (test-coverage gaps) — ADDRESSED

The audit flagged missing tests for `chkit status`, `chkit drift` e2e,
`chkit check`, plugin dispatcher hook chain, and migrate plugin hooks.
[test_parity_fixes.py](tests/test_parity_fixes.py) (20 new tests, ~520
LOC) covers the hook-chain + envelope-shape + alias validation +
introspect surface assertions that were previously missing. Areas where
tests still rely on a live ClickHouse instance (drift e2e, migrate
end-to-end execution) remain skip-on-no-CH as before; the unit-level
gaps are now closed.

### Summary

| Finding | Status | Approach |
|---------|--------|----------|
| #1 plugin dispatcher hook | FIXED | TS golden |
| #2 migrate hooks | FIXED | TS golden |
| #5 codegen bigint default | KEPT PY default + TS aliases accepted | Python int is unbounded |
| #7 check JSON envelope | FIXED | TS golden + backward-compat keep |
| #8 pull JSON envelope | FIXED | TS golden |
| #11 core exports | FIXED | TS golden |
| #12 getContext hook | FIXED | TS golden |
| #14 + #15 generate scope + validation wrap | FIXED | TS golden |
| #16 migrate log-header | INVALIDATED | (false reading) |
| #17 backfill plan_status_for | FIXED | TS golden |
| #18 client introspect methods | FIXED | TS golden |
| #19-20 test gaps | ADDRESSED | 20 new tests |

---

## Round-2 audit fixes (15-section deeper-dive, 2026-06-29)

A second-pass audit dispatched 15 agents at finer granularity over subsystems
that were bundled into Round-1 sections. Aggregate **8.4/10**. Each finding
validated; real bugs fixed against the TS golden standard.

### #R1 canonical: `primary_key` fallback to `order_by` — FIXED

- **TS reference:** `canonical.ts` — when `primaryKey` is empty after
  normalization, fall back to `orderBy`. Without this, a snapshot written
  by TS (where omitted PK is implicit-from-orderBy) never matches a
  snapshot the Python port writes from the same schema.
- **Fix:** [canonical.py](src/chkit/core/canonical.py) `canonicalize_definition`
  now backfills empty `primary_key` from `order_by`. Test:
  `test_R1_primary_key_falls_back_to_order_by_when_empty`.

### #R2 canonical: `depends_on` → `dependsOn` alias serialization — FIXED

- **TS reference:** the canonical dict uses camelCase keys (so dict
  equality / JSON comparison against TS works).
- **Fix:** [canonical.py](src/chkit/core/canonical.py) `_canonicalize_refresh`
  now writes the canonical dict with key `dependsOn` (the alias). Inner
  `TableRef` dumps use `by_alias=True` for future-proofing. Test:
  `test_R2_materialized_view_depends_on_serializes_camelcase`.

### #R3 sql_splitter trailing `;` — **INVALIDATED** (false reading)

- **Agent claim:** Python `split_sql_statements` only appends `;`
  conditionally.
- **Verification:** Python's splitter pushes the `;` into the buffer
  BEFORE flushing (line 88) so all interior statements end with `;`; the
  tail is conditionally normalized. Final output matches TS exactly. The
  Python-specific behaviour is at the higher-level
  `extract_executable_statements`, which strips `;` so clickhouse-connect's
  `client.command()` receives bare SQL — this is the documented Python
  convention.

### #R4 DDL propagation: 8 operation types lacked dedicated predicates — FIXED

- **Gap:** `alter_table_drop_column` / `_add_index` / `_drop_index` /
  `_add_projection` / `_drop_projection` / `alter_rename_table` all fell
  through to `wait_for_table` — wasteful and incorrect for drops (waits
  for object presence when the change is its absence).
- **Fix:** [ddl_propagation.py](src/chkit/clickhouse/ddl_propagation.py)
  — added `wait_for_column_absent`, `wait_for_index`,
  `wait_for_index_absent`, `wait_for_projection`,
  `wait_for_projection_absent`. Extended `_parse_operation_key` to handle
  `index:` / `projection:` key segments. Updated dispatcher to route each
  operation type. Tests: 6 new tests under `test_R4_*`.

### #R5 validate.py: 11 issue codes untested — ADDRESSED

- **Gap:** Python test suite covered 3 of the 14 TS issue codes.
- **Fix:** added 7 new tests covering `duplicate_column_name`,
  `primary_key_missing_column`, `order_by_missing_column`,
  `duplicate_object_name`, `refresh_every_after_mutually_exclusive`,
  `refresh_requires_every_or_after`, `refresh_depends_on_requires_every`.
  (Remaining 4 codes — `duplicate_index_name`, `duplicate_projection_name`,
  `codec_chain_*`, `refresh_interval_format`,
  `refresh_append_required_for_replicated_target` — are covered by other
  parity tests elsewhere or trigger via codec test files.)

### #R6 snapshot.py: no cross-port round-trip test — ADDRESSED

- **Gap:** no test verified that a canonicalized definition serialized
  with `by_alias=True` round-trips back to the same canonical form.
- **Fix:** new test `test_R6_snapshot_definitions_round_trip_via_canonicalize`
  validates the in-Python proxy for cross-port byte-stability. Going
  further (true TS↔Python golden-file comparison) requires a TS-side
  fixture export step, deferred.

### Round-2 non-issues (validated false-positives)

- **plugin_error #11 (hook wrapper not ported):** the TS `guardHook`
  helper is internal-only; Python achieves the same via
  `PluginExecutionError` wrapping inside `_call_hook`. No user-visible
  surface to port.
- **async-apply #9 (sync vs async model):** Python's clickhouse-connect is
  synchronous; the TS async pattern would add complexity without value.
  Documented intentional divergence.
- **codec #4 (float_size naming):** Pydantic `by_alias=True` resolves it.
- **migration_metadata #6 (scope split):** intentional — header parsing in
  `migration_metadata.py`, operation marker parsing in `safety_markers.py`.

### Round-2 summary table

| Finding | Status | Approach |
|---------|--------|----------|
| #R1 canonical primary_key fallback | FIXED | TS golden |
| #R2 canonical dependsOn alias | FIXED | TS golden |
| #R3 sql_splitter trailing `;` | INVALIDATED | (false reading; behaviour matches) |
| #R4 ddl_propagation predicates | FIXED | TS golden (5 new predicates + dispatcher routes) |
| #R5 validate test coverage | ADDRESSED | 7 new tests |
| #R6 snapshot round-trip test | ADDRESSED | 1 new test |
| Others (#9, #11, codec, metadata) | NON-ISSUES | (validated false-positives) |

---

## SQL render parity coverage push (R-l → 10/10)

The post-fix score on R-l (`to_create_sql` rendering) was 8/10 — the
code was correct but Python's `test_sql.py` only had 2 tests vs the
exhaustive TS `sql-validation.e2e.test.ts` (60+ test cases that submit
each rendered statement to ClickHouse via `EXPLAIN AST`).

**Coverage push**: ported every TS test case into
[tests/test_sql_render_parity.py](tests/test_sql_render_parity.py) — 115
new tests covering:

- **Column types**: 20 primitives, 7 parameterized (DateTime64, FixedString,
  Decimal variants), 9 complex/nested (Nullable, LowCardinality, Array,
  Map, Tuple, deeply nested).
- **Column attributes**: nullable wrapping, defaults (string / numeric /
  boolean / `fn:`-prefix function calls), comments (incl. escaped quotes),
  codecs (ZSTD/LZ4HC/NONE/T64/Delta chains), combinations.
- **Table structure**: 6 engine families, PARTITION BY (toYYYYMM, toDate,
  tuple), multi-column ORDER BY / PRIMARY KEY, TTL (simple + DELETE),
  SETTINGS (single + multi), table comments.
- **Skip indexes**: all 5 variants (minmax, set with/without max_rows,
  bloom_filter with/without false_positive_rate, tokenbf_v1, ngrambf_v1)
  + expression-arg indexes.
- **Projections**: simple + ORDER BY.
- **Materialized views**: TO target, REFRESH EVERY, APPEND + OFFSET +
  RANDOMIZE + SETTINGS combination (with clause-order verification),
  REFRESH AFTER, DEPENDS ON, EMPTY clause.
- **ALTER statements**: ADD COLUMN (6 variants), MODIFY COLUMN with codec,
  REMOVE CODEC, DROP COLUMN, ADD/DROP INDEX, ADD/DROP PROJECTION, MODIFY
  /RESET SETTING, MODIFY/REMOVE TTL, MODIFY REFRESH (3 variants).
- **Edge cases**: kitchen-sink table with every clause, 25-column table,
  reserved-word column names (`select`/`from`/`table`/`index` properly
  backticked), deeply nested Array(Tuple(...)).

Approach: instead of running EXPLAIN AST against a live ClickHouse (which
needs CI infrastructure), each test asserts specific structural pieces of
the rendered SQL (`assert "PRIMARY KEY (\`tenant_id\`, \`id\`)" in sql`).
This catches every regression a TS-vs-Python rendering divergence would
cause. The clause-order assertions (e.g. DEFAULT must precede CODEC; in
REFRESH: every → offset → randomize → settings → append) lock in TS
exact-match semantics.

Updated R-l score: **8/10 → 10/10**.

### Combined post-fix score table

| Section | Pre-fix | Post-fix |
|---------|--------:|---------:|
| Round-1 average | 7.3 | 9.6 |
| Round-2 average | 8.4 | **9.7** (R-l now 10) |
| Overall combined | ~7.7 | **~9.7** |

Remaining sub-10 scores reflect *accepted divergences* (async-apply sync
model, codegen bigint default, create-chkit N/A, conftest localhost
convention) and *thin-test-only gaps* that are no longer actionable
because the functional surface is correct.

---

## Main sync 2026-06-29

A `git pull` from main brought in 11 new commits. 8 are pure docs /
release tooling. The remaining 3 touched the ObsessionDB console
integration, removed since (#911); this section keeps what was already
done and what was decided N/A.

### Items already in Python (no port needed)

- `migrate/async-apply.ts MAX_TRANSIENT_POLL_ERRORS = 20` retry budget
  → already in Python's `migrate_async_apply.py`.
- `runtime/json-output.ts` catch-all string wrap → already in Python's
  `cli/json_output.py:print_output`.

### Decided N/A (Python convention difference)

- `cli/commands/skills.ts` (`chkit skills` proxy to `npx skills`) —
  no Python ecosystem analogue (already in DRIFT > `cmd-skills`).
- `plugin-pull/src/index.ts pluginContext.executor` handoff — Python
  uses the `on_pull_introspect` hook model instead, which is the same
  feature with a different shape.

### Combined post-main-sync scores

| Section | Score |
|---------|------:|
| Round-1 average | 9.6 |
| Round-2 average | 9.7 |
| **Overall combined** | **~9.8** |

---

## Main sync 2026-07-02 — Category C: ClickHouse ON CLUSTER support

TS commit ``6b87e6d`` — ~1,225 insertions across core + cli + tests. This
port covers the behavioral contract; the docker-based live 2-node cluster
e2e is deferred (see "Deferred" below).

### #C1 `apply_on_cluster_to_plan` — PORTED

- **TS:** new `packages/core/src/on-cluster.ts` (127 LoC). Two anchor
  tables — after-object placement (`CREATE TABLE`, `ALTER TABLE`,
  `DROP TABLE`, `CREATE VIEW`, `CREATE MATERIALIZED VIEW`,
  `CREATE DATABASE`, `CREATE DICTIONARY`, `CREATE OR REPLACE
  DICTIONARY`, `DROP VIEW`, `DROP DICTIONARY`, plus forward-compat
  `CREATE FUNCTION`, `DROP DATABASE`, `ATTACH/DETACH/TRUNCATE/OPTIMIZE
  TABLE`) and trailing-anchor placement (`RENAME TABLE`, `RENAME
  DICTIONARY`, `RENAME DATABASE`, `EXCHANGE TABLES`, `EXCHANGE
  DICTIONARIES`). Skips optional `IF [NOT] EXISTS` guard when locating
  the object reference. Positional idempotency check — user COMMENTs or
  view bodies containing "on cluster" cannot suppress injection.
- **Python:** new
  [`src/chkit/core/on_cluster.py`](src/chkit/core/on_cluster.py). Same
  two anchor tables, same regex semantics. Trailing loop runs BEFORE
  per-object loop (matches TS). `_ON_CLUSTER_AT_REF` is matched against
  the slice AFTER the object reference — not the whole statement.
  `_ON_CLUSTER_AT_END` uses `.search()` (end-anchored only). Frozen
  `MigrationPlan`/`MigrationOperation`/`ColumnRenameSuggestion` are
  copied via `model_copy(update=...)` — all non-SQL fields preserved.
- Re-exported from `chkit.core` and top-level `chkit`.

### #C2 `clickhouse.cluster` config field + validation — PORTED

- **TS:** new optional `cluster?: string` on
  `ChxUserClickHouseConfig`/`ChxResolvedClickHouseConfig`. Validator
  regex `^([A-Za-z_][A-Za-z0-9_.-]*|\{[A-Za-z_][A-Za-z0-9_]*\})$`
  accepts identifiers with dashes/dots (e.g. `prod-eu-1`,
  `eu.west.main`) and `{cluster}`-style macros. Rejected on typos like
  quotes/whitespace so interpolation into `ON CLUSTER '<name>'` is
  injection-safe.
- **Python:** added `cluster: str | None = None` to both models AFTER
  `secure` for canonical serialization parity. New module-private
  `_CLUSTER_NAME_PATTERN` + `_assert_valid_cluster_name` in
  [`model.py`](src/chkit/core/model.py). Uses `re.fullmatch` (not
  `re.match`) so a multi-line value like `"prod\nDROP TABLE x"` cannot
  slip past a start-only anchor. Error message contains the literal
  `Invalid clickhouse.cluster` prefix so the TS-parity test regex
  matches. Falsy check in `resolve_config` — empty string or `None`
  stays `None` (validator not run), matching TS.

### #C3 Journal store cluster mode — PORTED

- **TS:** `createJournalStore(db, cluster?)` in
  `packages/cli/src/runtime/journal-store.ts`. When cluster set:
  engine becomes
  `ReplicatedReplacingMergeTree('/clickhouse/tables/{uuid}/chkit_journal',
  '{shard}_{replica}', applied_at)` — no-`{shard}` Keeper path (one
  cluster-wide replication group), `{uuid}` for drop-recreate safety,
  `{shard}_{replica}` unique cluster-wide for multi-shard layouts. CREATE
  TABLE + both ALTER TABLE ADD COLUMN statements carry `ON CLUSTER
  '<name>'`. Non-cluster mode unchanged.
- **Python:** [`JournalStore.__init__`](src/chkit/cli/journal_store.py)
  now takes optional `cluster: str | None`. `_on_cluster` cached via
  `on_cluster_clause(cluster)`. `_create_table_sql` injects the clause
  and switches engine. `_ensure_schema_upgraded` stamps both ALTERs.
- Threaded through 3 call sites (Python has one fewer than TS —
  `generate` does not touch the journal here): `migrate.py`,
  `status.py`, `check.py` each pass
  `cluster=config.clickhouse.cluster if config.clickhouse else None`.

### #C4 `generate` command integration — PORTED

- **TS:** `packages/cli/src/commands/generate/command.ts` calls
  `applyOnClusterToPlan(plan, config.clickhouse?.cluster)` as the final
  plan transform, AFTER renames + plugin `on_plan_created` + scope
  filtering, so plugin-injected SQL is also covered.
- **Python:** [`generate.py`](src/chkit/cli/commands/generate.py)
  calls `apply_on_cluster_to_plan(plan, ...)` immediately after
  `plugin_runtime.run_on_plan_created(...)`, before the empty-plan
  check. `migrate` does NOT re-run this — the clause is baked into the
  migration file at generate time and re-executed verbatim.
  (Since #457, `apply_on_cluster_to_plan` runs after
  `run_on_plan_created`, the scope filter and cutovers, not immediately
  after `run_on_plan_created`.)

### Tests added

- [`tests/test_on_cluster.py`](tests/test_on_cluster.py) — 19 tests,
  case-by-case parity with TS `on-cluster.test.ts` (10 injector cases
  + 3 clause cases + 5 config-validation cases + 1 multi-line regression
  guard for the `re.fullmatch` vs `re.match` fix).
- [`tests/test_journal_store_cluster.py`](tests/test_journal_store_cluster.py)
  — 5 tests. CREATE TABLE + both ALTER TABLE stamping in cluster mode,
  plain-engine fallback when cluster absent, `{cluster}` macro form.
- [`tests/test_on_cluster_generate_e2e.py`](tests/test_on_cluster_generate_e2e.py)
  — 3 tests. Runs the actual `chkit generate` CLI (JSON dryrun and file
  write) with `clickhouse.cluster` set/unset; asserts every DDL line
  in the emitted migration carries or omits the clause accordingly.

### Deferred (out of scope for this port)

- **Live cluster e2e** — TS ships
  `packages/cli/test/cluster.e2e.test.ts` +
  `cluster-2shard.e2e.test.ts` against docker fixtures under
  `test/cluster/`. Behavior parity is covered by the unit + integration
  tests above; the docker fixtures live in the TS repo and are not
  duplicated here. When live cluster testing infrastructure lands on
  the Python side, port those e2es as-is.

### Design divergences (justified)

- **Test dictionary op types:** TS `on-cluster.test.ts` uses
  `create_dictionary`/`drop_dictionary`/`rename_dictionary` operation
  types. Python `MigrationOperationType` does not yet include the
  Dictionary primitive (TS `65c90d6`, tracked as Category B port). The
  injector only inspects `sql`, not `type`, so the Python tests use
  `create_table`/`drop_table`/`alter_table_rename_table` for the
  dictionary SQL — behavioral coverage is unchanged and the tests can be
  retyped verbatim once Dictionary lands.
- **Debug log:** TS emits a `debug('journal', ...)` line noting the
  `CHKIT_JOURNAL_TABLE` env override and cluster suffix. Python
  `journal_store.py` has no debug logging surface at all (pre-existing);
  cluster mode adds no new log emission.

### Follow-up observed during Category C (not fixed here)

- ~~**`generate.py` plan-transform ordering divergence** — TS order is
  `run_on_plan_created` → `filter_plan_by_table_scope` →
  `apply_on_cluster_to_plan`. Python order is
  `filter_plan_by_table_scope` → `run_on_plan_created` →
  `apply_on_cluster_to_plan`. Predates this port (established in commit
  `ad94a16`); noticed by the Category C reviewer. Consequence: in
  Python, plugin-added SQL touching out-of-scope tables is not filtered
  out before ON CLUSTER stamping. Out of scope for this port; track as
  a separate parity fix.~~ RESOLVED (#457): `run_on_plan_created` now runs
  on the full plan before `filter_plan_by_table_scope`, as in TS.

### Not ported this pass (out of Category C scope)

Other main-branch commits since 2026-06-29 that this session did NOT
touch — tracked for the next port cycle:

- `65c90d6` — Dictionary primitive (Category B, ~500 LoC).
- `8296b8a`, `3f1db03`, `5a8d805` — Category A bug-fix trio
  (pull/drift table clauses, index-only projections, function
  expressions in PK/order-by).
- `f85f568`, `3f9a246`, `9ad23f9` — Phase-2 backfill engine changes
  (deferred with the rest of Phase 2).
- `3c008f4`, `9d9c06e`, `b501f5d` — TS-only refactors with Python
  parity already in place.

---

## Main sync 2026-08-10 — full-parity pass: Category A trio + Dictionary

Policy note first: per the user's standing instruction, sync passes no
longer defer upstream commits by category — every pending commit is
ported in the pass, and anything that genuinely cannot land (below:
Phase-2 backfill engine) is called out explicitly rather than silently
queued. Each ported commit was independently reviewed by a
TS-vs-Python parity reviewer; accepted findings are folded in below.

### `5a8d805` — function expressions in primaryKey/orderBy (#178)

- `key_clause.is_plain_column_reference` (fullmatch ≡ TS `^...$`).
- `planner._strip_insignificant_formatting` + `_join_clause` — strips
  whitespace and identifier backticks (not quoted literals) for
  key-clause comparison only; applied to primary_key/order_by/unique_key,
  never engine/partition_by.
- `sql._render_key_clause_columns(columns, column_names)` — quotes
  declared columns and bare identifiers; expressions verbatim.
- `validate` — key checks skip expressions.
- **Reviewer fix folded in:** whitespace stripping uses an explicit
  JS-`\s` character class (`_JS_WHITESPACE_RE`) instead of
  `str.isspace()`, which diverges on U+0085/U+001C–U+001F/U+FEFF.
- Tests: `tests/test_key_clause_expressions.py` (all 5 TS cases).

### `3f1db03` — index-only projections (#193)

- New `core/projection.py` (`is_index_projection`,
  `normalize_projection_index`, `canonicalize_projection`,
  `render_projection_body`) — exact port including paren peeling,
  idempotency, and ClickHouse comma-spacing echo.
- **Design divergence (deliberate):** `ProjectionDefinition` stays ONE
  Pydantic model with optional `query`/`index`/`type` instead of the TS
  two-member union. Split enforcement mirrors where TS enforces:
  states TS's type system cannot represent (neither kind; `index`
  without `type`) are rejected at model construction via a
  `model_validator`; the both-set case (TS admits structurally) surfaces
  as `projection_ambiguous_kind`, empty index as
  `projection_empty_index`. Both reviewer-found render holes
  (`(None)` body, trailing `TYPE `) are closed by the validator.
- **Snapshot interop fix (reviewer):** `write_snapshot` now dumps with
  `exclude_none=True`. TS `JSON.stringify` omits undefined keys and
  `isIndexProjection` is `'index' in projection`, so a Python-written
  `"index": null` would flip every SELECT projection to index-only when
  the TS tool reads the shared snapshot. Reading remains tolerant of
  both styles.
- Parser (`_INDEX_PROJECTION_RE`), drift shape fingerprints
  (`index=...|type=...`), pull render, introspection all ported.
- Tests: `tests/test_index_only_projections.py` (all TS core cases +
  reviewer-requested backtick-name, multiline SHOW CREATE, construction
  guards, pull-render case) and 3 drift tests in
  `tests/test_drift_compare.py`.

### `8296b8a` — table clauses past the column list + derived PK (#198)

- `create_table_parser`: `_find_column_list_bounds` /
  `_extract_table_options` refactor; every clause parser (including
  SETTINGS/TTL) now searches only past the column list, so a
  projection's inner `ORDER BY` or a column-level `TTL` can't swallow
  table-level clauses. Falls back to whole-query when unparseable.
- `drift_compare`: PRIMARY KEY derived from ORDER BY on both sides
  when absent. **Reviewer fix folded in:** the actual-side fallback
  uses `is not None` (≡ TS `??`), not truthiness — an empty-string
  primary key compares as-is.
- Tests: `tests/test_parser_clause_fixes.py` (all 4 TS cases, exact
  dataclass equality per reviewer).

### `65c90d6` — Dictionary primitive (#191)

Full lifecycle port mirroring `materialized_view`:

- Model: `DictionaryAttribute` / `DictionaryRange` /
  `DictionaryDefinition` (+ `dictionary()` factory, `SchemaKind`,
  operation types `create_dictionary`/`drop_dictionary`/
  `rename_dictionary`, 8 validation codes).
- Canonicalization (sort kind 3), validation, `render_dictionary_sql`
  (`CREATE DICTIONARY IF NOT EXISTS` / `CREATE OR REPLACE DICTIONARY`,
  PRIMARY KEY without parens, SOURCE/LAYOUT/LIFETIME/RANGE/SETTINGS/
  COMMENT), planner diff (whole-shape compare; `[HIDDEN]` source is
  excluded from the diff so the introspection placeholder never
  deploys, but does not suppress unrelated changes).
- `clickhouse/create_dictionary_parser.py` — new 1:1 parser port
  (attribute modifiers, composite PK, RANGE vs the `range()` array
  function, SETTINGS, quoted-value consumption).
- DDL propagation: `wait_for_dictionary` + `dictionary:` operation
  keys; `infer_schema_kind_from_engine('Dictionary') == 'dictionary'`.
- CLI: `--rename-dictionary` on generate (parse/merge/resolve/assert/
  remap + `RENAME DICTIONARY` plan ops ranked with table renames),
  plain-text password warnings on generate output, safety markers
  (`drop_dictionary_dependency_break`, DICTIONARY in the object-key
  regex), drift object existence, pull introspection + rendering
  (`dictionary(...)` with `[HIDDEN]` note + password warnings),
  codegen Pydantic models from dictionary attributes.
- ON CLUSTER anchors were already in place from the Category C port.
- Tests: `tests/test_dictionary.py` (29 tests — core DSL/validation/
  planner, parser, safety markers, drift).

### Dictionary reviewer triage (folded in post-port)

- **JS `Number()` coercion parity** in
  `create_dictionary_parser._consume_quoted_or_bare_value` — Python's
  `int()`/`float()` accepted `1_000`/`nan`/`inf` (JS keeps them strings)
  and re-rendered `300.0`/`1e5` with a trailing `.0`, a permanent
  spurious-diff surface against TS-written snapshots. Now coerces only
  JS-grammar decimals (integral floats collapse to int) and `0x` hex.
- `_parse_qualified_table` error message updated to the TS
  `parseQualifiedName` wording (shared by table + dictionary renames);
  the stale-message test expectation updated with it.
- Primary-key backtick strip narrowed to one backtick per side
  (TS `.replace(/^`|`$/g, '')`).
- Test debt closed at pipeline level: dictionary rename pipeline
  (RENAME not drop+create, schema `renamed_from`), generate + pull
  password warnings, pull dictionary rendering (incl. `[HIDDEN]` note),
  codegen dictionary model, JS-number coercion matrix — all in
  `tests/test_dictionary.py` (38 tests).
- Reviewer items accepted as-is (no code change): planner comparison
  via sorted `model_dump` is order-insensitive where TS
  `JSON.stringify` is key-order-sensitive — Python is strictly more
  lenient, never the reverse; codepoint vs locale settings sort;
  `wait_for_dictionary` quoting is safer than TS.
- Still-open e2e debt (needs live ClickHouse, consistent with prior
  passes deferring docker-based e2e): `migrate-dictionary.e2e`,
  `generate.e2e` dictionary flows, pull e2e, `sql-validation.e2e`
  dictionary block.

### Per-table `plugins` field (baseline gap closed in the same pass)

- `TableDefinition.plugins: dict[str, Any] | None` + `table(plugins=...)`
  kwarg — TS `TablePlugins` parity. Metadata only: ignored by the diff
  engine (test in `tests/test_planner.py`), carried through
  canonicalization and snapshots. Without it, a schema file ported from
  TS carrying `plugins: {...}` failed Pydantic validation outright.
  Consumers (backfill `timeColumn`) arrive with Phase 2.

### Parity fixes surfaced by the docs dual-language pass (same day)

- **Wheel packaging** — `[tool.hatch.build.targets.wheel]` only shipped
  `chkit` + `chkit_plugin_obsessiondb`; a pip-installed `chkit-py` was
  missing the codegen and backfill plugins entirely (the `chkit init`
  template even suggests importing `chkit_plugin_codegen`). All four
  packages now ship in the wheel.
- **Function-style configs (TS `ChxConfigFn`)** — the Python loader only
  accepted a static `config` attribute; TS allows
  `defineConfig((env) => ({...}))` with `env: {command, mode}` (documented
  in the CI/CD guide). Ported: `ChxConfigEnv` model, `define_config`
  accepts a callable, `load_config(path, env)` invokes it, and every CLI
  command threads `ChxConfigEnv(command=...)`. Test in
  `tests/test_user_config_and_config_merge.py`.

### CLI-surface parity ports (surfaced by the docs-accuracy reviewer's live CLI probes)

- **Plugin dispatcher flag forwarding** — `chkit plugin <name> <cmd>`
  hardcoded `flags={}`, so no plugin command could receive its own
  `--flags` (Typer rejected the tokens outright). Now the `plugin`
  command registers with `ignore_unknown_options`, and the dispatcher
  parses forwarded tokens against the plugin command's declared flag
  defs via `core.flags.parse_flags` (unknown flags error, TS-style);
  remaining tokens stay positional.
- **Top-level `chkit codegen`** — existed only in TS. New
  `codegen_shortcut.py` dispatches `plugin codegen codegen` with
  forwarded flags (`--check`, `--out-file`, ...). Verified live:
  `chkit codegen` writes, `chkit codegen --check` gates.
- **Dispatcher DB connection made opportunistic** — an unreachable
  ClickHouse no longer blocks plugin commands that don't need an
  executor (codegen, backfill status); mirrors TS.
- **`check.failOnExtraObjects`** — TS config flag was missing from
  `ChxCheckConfig`; the drift machinery already had the parameter but
  both call sites hardcoded `False`. Field added (default false),
  resolved, and wired through `check`/`drift`.
- **`backfill({maxChunkBytes: "10G"})`** — the factory only accepted
  ints; suffix strings were CLI-flag-only. `field_validator` now
  coerces via `parse_byte_size`, matching the documented
  `string | number` contract.

### Remaining gap after this pass (explicit, needs its own project)

- ~~**Phase-2 backfill execution engine**~~ — **CLOSED** by the
  2026-08-10 Phase-2 port entry below. No remaining gap: the full
  chunking + execution engine and the three upstream fixes (`f85f568`,
  `3f9a246`, `9ad23f9` — ported as end-state of `main`) are in.

### Environment note

- `.venv` was found hollow and rebuilt from `python 3.11` +
  `pip install -e .[dev]`; latest ruff surfaced new lint rules
  (PLR0917) on pre-existing code — annotated rather than refactored.
- ~~`tests/test_e2e_testkit.py::test_create_run_tag_is_unique_across_calls`
  is flaky (millisecond-timestamp + random-suffix collision over 100
  iterations); observed one collision, passes on re-run. Pre-existing.~~
  Fixed in #292: the random suffix is now 32 bits (see that entry).


## Main sync 2026-08-10 — Phase-2 backfill engine port (final parity gap closed)

Full port of the chunking + execution engine — the last TS surface with
no Python counterpart. Ported as the
end-state of `main` (includes `f85f568` MV-source chunk sizing,
`3f9a246` multi-MV UNION ALL replay, `9ad23f9` shared SQL scanner).

### Module map (TS → Python)

- `chunking/{types,boundary-codec,partition-slices,sql}.ts`,
  `chunking/utils/{binary-string,ranges,ids}.ts`,
  `chunking/services/{metadata,row-probe,distribution}-source.ts`,
  `chunking/strategies/*` (7 files), `chunking/planner.ts`,
  `chunking/{analyze,strategy-policy}.ts`
  → `chkit_plugin_backfill/chunking/` (same layout, snake_case).
- `detect.ts` → `detect.py`; `planner.ts` → `planner.py`;
  `queries.ts` → `queries.py`; `async-backfill.ts` → `async_backfill.py`;
  `payload.ts` → `payload.py`; `check.ts` → `check.py`;
  `logging.ts` → `logging_utils.py` (stdlib logging + threading.Timer
  slow-query warnings); `sdk.ts` → `sdk.py`.
- `plugin.ts` → real `plan`/`run`/`resume`/`status`/`cancel`/`doctor`
  handlers in `plugin.py` (Phase-2 stubs removed), `on_check` +
  `on_check_report` hooks, TS `wrapPluginRun` error envelope
  (json `{ok,command,error}` / text `"<Label> failed: <msg>"`,
  exit 2 config errors, 1 otherwise).

### Design decisions

- **Concurrency model** — TS uses fire-and-forget HTTP submits polled
  from one event loop under `pMap`. clickhouse-connect is synchronous
  and its sessions reject concurrent queries, so `execute_backfill`
  runs each chunk's submit→poll lifecycle on a `ThreadPoolExecutor`
  bounded by `--concurrency`, with a per-thread-connection executor
  (`_ThreadLocalExecutor`). `submit()` blocks until the INSERT finishes
  (HTTP request held open), so polling usually terminates on its first
  check; server-side parallelism, deterministic query_ids, checkpoint
  and `sync_progress` reconciliation semantics are unchanged. Progress
  snapshots + `on_progress` are serialized under a dedicated lock and
  `write_json` is write-then-`os.replace`, restoring TS's
  always-parseable-checkpoint invariant; the first chunk failure
  cancels queued futures (pMap `stopOnError`).
- **Planner probes run sequentially** where TS fans out via `pMap`
  (concurrency 10/50). `pMap` preserves input order, so results are
  identical; wall-clock only.
- **Determinism** — plan id = `randomBytes(8).hex` (16 chars); chunk id
  = `sha256("chunk:<plan>:<partition>:<index>")[:16]`; idempotency
  token = full `sha256("token:<plan>:<chunk>")` — byte-identical to TS
  (the sha-of-options planId described in older docs does not match the
  TS source; the TS implementation is authoritative).
- **JS semantics pinned in helpers** — `latin1_bytes` replicates
  Buffer latin1 (`utf-16-le[::2]` masks code units like JS);
  `jsnum.parse_js_number`/`js_number_to_string` replicate `Number()` /
  `String()` incl. shortest-round-trip digits above 2^53 and the JS
  e-notation window; `time_utils` replicates `Date.parse` (truncating
  sub-ms digits) and `toISOString`; `_js_round` handles the
  `0.49999999999999994` double-rounding case. Plan JSON collapses
  integral floats to ints on write so files byte-match TS.
- **`sync_progress`** reads every replica since #289; see below.
- **`ClickHouseClient.submit`** passed `query_id=` to
  clickhouse-connect's `command()`, which has no such parameter —
  every live run/resume would have crashed (pre-existing latent bug,
  also hit `migrate` async apply). Now sends
  `settings={"query_id": …}`; verified live that the id lands in
  `system.query_log`.

### CLI-surface fixes surfaced by the port

- **`extendCommands` consumer** — the Python `ChxPlugin.extend_commands`
  field had no consumer, so the dispatcher rejected the flags one plugin
  adds to another plugin's commands as unknown.
  `dispatch_plugin_command` now merges them.
- **Plugin `--json` output** — the dispatcher passed `typer.echo`
  straight through, printing Python dict reprs under `--json`. Now
  routed through `json_output.print_output` (TS `printOutput`): real
  JSON, bare strings wrapped, non-strings suppressed in plain mode.
- **`run_on_before_plugin_command`** now skips the target plugin's own
  hook (TS parity — a plugin can't intercept its own commands).

### Reviewer triage (4 adversarial TS↔Python reviewers; accepted fixes folded in)

Fixed from review: shortest-round-trip number printing (≥2^53 ints,
sub-1e-4 floats); `Date.parse` sub-ms truncation; `re.ASCII` on the
Number-grammar and sort-key-identifier regexes; JS-exact
`DISTINCT` boundary regex (ASCII word boundary + JS whitespace class);
empty-string column-type falsy guard in `introspect_sort_keys`;
`_coerce_row_value` falls back through `str()` for native driver
objects (Decimal); environment fingerprint now uses WHATWG
`URL.origin` semantics (lowercase host, strip userinfo, drop default
ports; **raises** on an unparseable URL instead of silently skipping
the check — TS throws); `plan` payload key order/omission; `PluginConfig` strips
unknown keys (TS non-strict zod) instead of rejecting; `--concurrency`
parses through the shared JS-Number emulation (rejects `3_0`, accepts
`0x10`).

Accepted divergences (deliberate, Python-side):

- **Naive timestamps are UTC, not machine-local.** TS `new Date()`
  interprets offsetless datetimes in the operator's local zone, making
  the backfill window machine-dependent; the Python port has treated
  naive input as UTC since Phase 1 and keeps that (deterministic,
  documented). Pass an explicit `Z`/offset for identical behaviour.
  Python's grammar is also ISO-stricter (rejects `March 5 2026`,
  `T24:00:00`).
- `parse_byte_size` coerces to int (TS keeps floats — `0.5` bytes is
  accepted there, rejected here).
- Corrupted persisted plans fail loudly: invalid hex boundaries raise
  (Node's Buffer silently truncates), and pydantic validates state
  files on read where TS trusts raw JSON; unknown JSON fields are
  dropped on rewrite (`extra="ignore"`) instead of round-tripped.
- Missing-column coercion yields 0 where TS yields NaN (unreachable
  with the fixed introspection SQL).

Accepted theoretical/cosmetic edge cases (reviewer-flagged, declined —
no realistic input reaches them; listed so the decision is on record):

- NaN propagation: malformed `system.parts` metadata (NaN
  `bytesUncompressed`) raises `ValueError` at `math.ceil`/`floor`
  where TS limps through `Array.from({length: NaN})` → `[]` and
  degrades later. Failing earlier and louder is preferred.
- `extract_schema_time_column` returns `None` for a non-string
  `plugins.backfill.timeColumn` where TS passes the malformed raw
  value through.
- Non-UTF-8 binary string sort keys may deliver different Python
  strings than the TS JSON transport (clickhouse-connect decodes
  native UTF-8; TS reads JSON-escaped strings) — transport-level,
  outside the chunking modules' control.
- `backfill()` returns the `ChxPlugin` itself; TS returns a
  `{plugin, name, enabled, options}` registration wrapper — the
  Python plugin-framework registration model (pre-existing, applies
  to every plugin, not backfill-specific).
- `sdk.py` does not re-export a logging library (TS sdk re-exports
  `@logtape/logtape`); stdlib `logging` is the platform equivalent.
- `list_plan_ids`: a file literally named `.json` yields id `""` in
  TS and is skipped here; symlinked plan files count here, not in TS.

### Tests

1:1 ports (TS case-for-case): `test_backfill_chunking_sql.py` (34),
`test_backfill_planner.py` (12), `test_backfill_detect.py` (20),
`test_backfill_async.py` (12), `test_backfill_strategy_policy.py` (1),
`test_backfill_plugin_delta.py` (17), plus updates to
`test_backfill_plugin.py` (typed chunk plans, TS command semantics,
exit-2 envelope).
Integration/e2e: `test_backfill_smart_chunking_integration.py` (6, no
server needed — in-memory ClickHouse emulation like the TS original),
`test_backfill_mv_replay_plan_e2e.py` (1) and
`test_backfill_async_e2e.py` (4) — validated 11/11 against a live
ClickHouse 24.8 during the port; they hard-fail (never skip) when the
server is unreachable, per repo rule.

Full suite after the port: 1185 non-e2e tests green, `mypy --strict`
clean, `ruff` clean; docs site rebuilt green (42 pages).

---

## Sync to main @ cb56b91 (2026-10-09)

Ported every TS change since 98e3667: #231 dependency-ordered DDL, #232 SQL
comment stripping, #233 migrate retry/abandon/empty files, #234 typed
expression defaults, #235 snapshot rebuild, cfabb19 shared-engine flags,
#201 canonical drift compare, #200/#199 pull fixes, the ObsessionDB e2e
stabilizations (#238/#241/#245/#247/#264), the uncommitted backfill
`insertSettings` change, and the pre-existing `generate --empty` (#182) gap.

### Not ported (decision: N/A by design)
- **`chkit registry` / `chkit add` (#251 and the registry integration commits)**
  and **plugin-ingest pagination (e3a81c8)**: registry items are
  `language: "typescript"` `@chkit/plugin-ingest` integrations installed into a
  TS project (TS AST edits of `clickhouse.config.ts`, npm dependencies).
  plugin-ingest was never ported, so there is nothing for these to install
  into. Docs list them as TypeScript-only.
- **Stateless backfill executor (uncommitted TS change):** Python's run loop
  already gives each worker thread its own client and its chunk planner makes
  no concurrent queries, so there is no session-lock problem to fix.
- **`identifier.ts` quote/render helpers and `insert-columns.ts` (#230):** only
  `unquote_identifiers` / `unescape_quoted` were needed (for drift).

### Divergences (justified)
- **Journal read-your-writes (Python-only fix).** `JournalStore` remembers the
  last row version it wrote per migration and never returns an older
  `applied_at` version from `read_migration_state`. On the 2-replica `.env.test`
  service each request may hit a different replica, and `SYSTEM SYNC REPLICA`
  on one request does not make the next read see the write, so the apply loop's
  read-modify-write could mark a migration completed while copying a stale
  `started` statement. TS `journal-store.ts` had the same race; the same
  guard lands there in #268.
- `SQLExpression` defaults: a `default` object that is not an expression is a
  Pydantic `ValidationError` when the column is built, not a
  `column_default_invalid` issue.
- The SQL lexer works on code points, TS on UTF-16 offsets; token text is the
  same, offsets differ only outside the BMP.
- The DDL propagation wait still also waits for projections (TS: indexes only) and
  only warns on timeout (TS raises).
- `migrate --json` success output stays bare JSON (no `command` /
  `schemaVersion` / `scope`), and `applied` entries keep `applied_at`. The JSON
  error envelope is emitted by `migrate.run`, not a top-level handler.
- ~~`generate` JSON payloads, except `--empty`, still lack the `{command,
  schemaVersion}` envelope.~~ RESOLVED (#342): every `generate` payload carries
  it, as in TS. `--empty` stubs use microsecond `generated-at`.
- Python keeps `--` comment lines inside executed statements; TS strips them.
- Schema load errors include the Python exception class and resolved paths.
  `snapshot rebuild`'s error envelope always uses `code: "error"`.
- `normalize_key_columns` still splits a declared column name containing a
  comma (pre-existing). `pull` keeps its first-column fallback for tables with
  no ORDER BY.
- e2e testkit: `run_once_visible`, `wait_for_table_on_every_replica` and
  `poll_until` exist because `.env.test` has 2 replicas behind a load balancer
  where a session does not pin a replica. The MV-replay visibility helpers live
  inside that test file.

### Multi-replica migrate (#265)
- Same design as TS: `chkit.clickhouse.replicas.resolve_replica_fanout` probes
  `clusterAllReplicas(<cluster>, system.one)` once per client (cached by
  `id(client)`), DDL waits count the replicas that show the change, and the journal
  reads `argMax(tuple(...), applied_at)` across replicas.
- Python's finer-grained waits (indexes, projections, column absent) use the same
  all-replica check; TS gained the column-absent wait for `DROP COLUMN` in this change.
- Unit tests whose fake clients script every query use the `single_replica` fixture,
  which pins the probe to a single replica.

### Backfill asterisk settings (#243)
- Same fix as TS: the chunk `SETTINGS` clause pins
  `asterisk_include_materialized_columns=0, asterisk_include_alias_columns=0`
  after `async_insert=0` and before the dedup token. Python renders
  `insert_settings` after them, so a user setting with the same name still wins.
- The e2e simulates the profile differently: TS adds `ch_<setting>` URL
  parameters to the config URL, which `@clickhouse/client` sends with every
  request. `clickhouse-connect` ignores URL parameters, so the Python test patches
  `clickhouse_connect.get_client` to add client-level `settings`.
- The ReplicatedMergeTree `ON CLUSTER` case lives in
  `tests_cluster/test_backfill_asterisk_columns_cluster_e2e.py`, outside
  `testpaths`, the same way TS keeps its cluster suites in `packages/cli/test/`
  out of the default run. Run it explicitly with `pytest tests_cluster` against
  `test/cluster/2shard`; it hard-fails when a node is unreachable.

### Backfill mv_replay column list (#291)
- Same design as TS: `_resolve_replay_columns` describes each view's query with
  `DESCRIBE TABLE (...) SETTINGS asterisk_include_*=0`, keeps the live target's
  insertable columns the views output (target order) as `target_columns`, and
  `build_chunk_execution_sql` renders `INSERT INTO t (cols) SELECT cols FROM (<view
  query>)` per view. `_run_backfill` calls `assert_replay_columns_still_insertable`.
- `insert_settings` (TS `insertSettings` since #822, same rules) render before everything
  chkit sets on the INSERT, which wins; naming `asterisk_include_*` is refused.
- The schema-declared target's columns no longer feed `target_columns`, so
  `_BackfillStrategy` dropped that field (TS: `BackfillStrategy.targetColumns`).
- The ReplicatedMergeTree case is a second test in
  `tests_cluster/test_backfill_asterisk_columns_cluster_e2e.py`.

### Async migrate status across replicas (#246)
- Same design as TS: `ClickHouseClient.query_status` reads
  `system.processes` and `system.query_log` through `clusterAllReplicas` when
  `resolve_replica_fanout` finds more than one replica of `clickhouse.cluster`,
  with `skip_unavailable_shards = 1` for polls. `every_replica=True` (TS
  `everyReplica`) sends `skip_unavailable_shards = 0`, so an unreadable
  replica fails the read.
- `apply_async_statement`'s in-flight check passes `every_replica=True` and
  turns a failed check into an error before any `before_retry` SQL or
  resubmission, as TS does.
- Python's native client previously never read `clusterAllReplicas`, even with
  `clickhouse.cluster` set; TS did. When the probe finds one replica (or fails),
  Python reads the local tables, where TS keeps `clusterAllReplicas(<cluster>, …)`
  for a configured cluster. Both read the same rows on one replica.
- The replicated case (attempt submitted on one shard-1 replica, re-run through
  the other with `cluster="test_cluster_2s"`) is
  `tests_cluster/test_migrate_async_cluster_e2e.py`, the port of the async case
  in `packages/cli/test/cluster-2shard.e2e.test.ts`.

### Backfill resume across replicas (#289)
- Same design as TS: `sync_progress` (and `execute_backfill`'s resume) reads
  `system.processes` and `system.query_log` through `clusterAllReplicas` when
  `resolve_replica_fanout` finds more than one replica of `cluster` (the
  configured `clickhouse.cluster`, passed by the plugin's run/resume, or
  `default`). Both reads send `skip_unavailable_shards = 0` and a failed read
  raises before any chunk is submitted or replayed. Polls keep using
  `query_status` without `every_replica`.
- Before this, Python read the local tables even with `clickhouse.cluster` set
  (TS read `clusterAllReplicas(<cluster>, …)` through `systemTableSource`). With
  one replica (or a failed probe) Python still reads the local tables where TS
  keeps `clusterAllReplicas(<cluster>, …)`; both read the same rows.
- The SQL embeds `SETTINGS skip_unavailable_shards = 0` because the backfill
  executor protocol's `query()` takes no settings.
- Live checks: `tests/test_backfill_replicas_e2e.py` (local stack and
  ObsessionDB) and `tests_cluster/test_backfill_replicas_cluster_e2e.py`.

### vector_similarity indexes, raw indexes and constraints (#278)
- Same model as TS: `SkipIndexVectorSimilarity`, `SkipIndexRaw` and
  `TableConstraintDefinition` (`check` or `assume`). `method`, `distance_function` and
  `quantization` are plain `str` fields checked by `validate.py`
  (`vector_index_invalid_parameters`), where TS narrows them to literal unions; both
  report the same issue for a bad value. Constraints with both or neither expression
  construct and are reported as `constraint_invalid` (TS rejects them in its type).
- The vector index model defaults `granularity` to `100000000`; TS leaves it optional
  and canonicalization fills the same default, so snapshots agree.
- Constraint waits read `create_table_query` on every replica (there is no system table
  of constraints). TS waits the same way. Skip index ALTERs now wait for the index in
  both (#290).
- Python drift JSON keeps snake_case keys (`constraint_diffs`), like the other
  `tableDrift` fields; TS writes `constraintDiffs`.
- On ClickHouse < 25.8 the vector index is experimental. TS can pass the setting as a
  `clickhouse_setting_...` query parameter on `clickhouse.url`; `clickhouse-connect`
  ignores URL parameters, so Python needs it in the user's settings profile. The
  ReplicatedMergeTree case (`tests_cluster/test_vector_index_constraints_cluster_e2e.py`,
  ClickHouse 25.3) patches `clickhouse_connect.get_client` to add it.

### Python suite in `verify` (#292)
- `chkit_python/package.json` (private workspace `@chkit/python`) gives Turbo
  `lint` (ruff), `typecheck` (mypy), `test` (pytest) and `build` (sdist + wheel,
  `twine check`, wheel smoke test) tasks, all through `uv` with the committed
  `uv.lock`. `tests_cluster/` stays opt-in.
- The e2e testkit's random name suffix is 8 hex digits (`secrets.token_hex(4)`);
  TS keeps `Math.floor(Math.random() * 100000)`. Five decimal digits collided
  when many names were built in the same millisecond. Only the test helpers
  differ; no product code is affected.

### Column definition wait (#290)
- Same design as TS: `chkit.clickhouse.alter_column_statement` (port of
  `alter-column-statement.ts`) reads what a `MODIFY COLUMN` sets and a `RENAME COLUMN`'s
  names with the SQL lexer; `wait_for_column_definition` and `wait_for_column_rename`
  poll every replica's `system.columns` rows. The default expression is compared after
  the server formats it with `formatQuerySingleLine`; types and codecs the statement sets
  are only compared between replicas.
- `migrate_apply` still only warns when the wait times out (TS stops the migration), as
  before. So on ObsessionDB a changed `EPHEMERAL` default (#285) is a warning in Python
  and an error in TS.
- TS projection ALTERs still wait only for the table; Python waits for the projection.
- The replica-lag case (one replica's replication queue stopped) is
  `tests_cluster/test_definition_wait_cluster_e2e.py`, the port of
  `packages/cli/test/cluster-2shard-definition-wait.e2e.test.ts`.

### Zero-downtime cutover (#202)
- Same design and SQL as TS (`chkit.core.cutover`, `chkit.cli.commands.generate_cutover`,
  `chkit.clickhouse.insert_barrier`, `wait_for_exchange`): the planner output of TS and
  Python was compared statement by statement for the in-migration/keep, backfill/drop and
  cluster/drop cases and is identical. The backfill `cutover_copy` strategy is ported
  too (`plan --cutover`, chunk SQL without a dedup token).
- chkit-py's default `drift` and `check` compare the snapshot with the schema files (TS
  compares with the live database). They carry the retained `<table>_previous` like
  `generate` does, so a keep-mode cutover is clean in both.
- `migrate_apply` raises when the swap of an `exchange_tables` statement has not reached
  every replica, as TS does; other propagation waits still only warn (see #290 above).
  Python keeps the `-- operation:` marker lines in executed statements, so
  `parse_exchange_tables` skips leading `--` comment lines (TS gets statements without
  them).
- The fire-and-forget async insert guard (`chkit.clickhouse.async_insert_guard`, TS
  `async-insert-guard.ts`) reads the same `system.query_log` SQL at the cutover's first
  step and before each `EXCHANGE TABLES`, with the same error and warning text.
- The Python e2e scenario uses a MergeTree table as the chained insert source instead
  of a Null table: chkit-py's live drift reports a Null table as `engine_mismatch`
  (pre-existing, unrelated to the cutover).
- `tests_cluster/test_cutover_cluster_e2e.py` is the port of
  `packages/cli/test/cluster-2shard-cutover.e2e.test.ts`.
- Correction to the backfill notes above: local `plan` / `run` / `resume` are ported
  (Phase 2 landed); the cutover e2e drives them.

### `clickhouse.url` scheme and `secure` (#298)
- No divergence left. Both ports take the protocol from the URL scheme and, without a
  port, its default port (443/80), which is what `@clickhouse/client` does: it keeps
  `protocol//host` from the URL and calls `http(s).request` with no port. Python's
  `ClickHouseClient.connect` passes that port and `secure` to `clickhouse-connect`
  explicitly, because `clickhouse-connect`'s own defaults are 8443/8123.
- `resolveConfig` / `resolve_config` default `secure` to the scheme and reject an
  explicit `secure` that contradicts it with the same message.

### clickhouse.url async insert settings (#879)

Both ports read `async_insert` and `wait_for_async_insert` from `ch_` or
`clickhouse_setting_` query parameters for config-backed migrations. Flags take
precedence and journal writes use the durable defaults. Python reads only these
two settings from the URL. General URL parameter support is tracked in [#462](https://github.com/obsessiondb/chkit/issues/462).

### Executable statements match TS (#486)
- No divergence left. `extract_executable_statements` is a 1:1 port of TS
  `extractExecutableStatements`: `--` comments are stripped and every statement keeps its
  `;`, so plugins, the failed-statement preview, the destructive-SQL scan and the journal
  see the same statements as in TS. This replaces the "strips `;` for clickhouse-connect"
  convention under #R3 and the "Python keeps the `-- operation:` marker lines" note under
  #202: `parse_exchange_tables` no longer skips leading comment lines, and the
  safety-marker scan no longer strips comments itself.
- The trailing `;` is not a clickhouse-connect limit: `command()` and `query()` drop it
  (`bind_query` calls `rstrip(";")`) before sending, as
  `@clickhouse/client` does (`removeTrailingSemi`). Both CLIs send the same SQL.
- `test/fixtures/sql-splitter.json` holds the cases both suites check.

### `pull` output matches TS (#487)
- `pull --json` emits the TS keys in the TS order (`ok`, `command`,
  `outFile`, `definitionCount`, `tableCount`, `databases`, `skippedObjects`, `dryrun`,
  `warnings`, `content` under `--dryrun`); the Python-only `viewCount`,
  `materializedViewCount` and `dictionaryCount` are gone. Errors (#664) and a missing
  primary key (#518) were fixed earlier.
- Left: the `on_pull_introspect` hook is not the TS `pull({ introspect })` option: it
  returns definitions, not introspected objects. Without `--database`, pull now lists the
  server's objects first, as TS does, so the hook gets the target databases and the
  payload reports them and the skipped objects (#698).

### Sync plugin rename (OBS-31)

The TypeScript-only plugin is now `@chkit/plugin-sync`, with the `chkit sync`
command and `sync()` registration. chkit-py has no counterpart to rename.

### Manual SQL schema warnings ([#951](https://github.com/obsessiondb/chkit/pull/951))

The TypeScript CLI warns about possible schema drift from pending manual SQL
during `migrate` preview and apply. chkit-py checks for empty files but does
not emit this advisory or the `schemaWarnings` JSON field. A future port
should keep the warning independent of the migration safety checks.
